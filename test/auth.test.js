import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import {
  authorizeSpotify,
  createSpotifyApi,
  parseSpotifyConfig,
  spotifyFetch,
} from '../build/utils.js';
import { configPath, mockConfig, mockHttp } from './helpers.js';

const refreshRequest = {
  url: 'https://accounts.spotify.com/api/token',
  method: 'POST',
  authorization: `Basic ${Buffer.from('test-client:test-secret').toString('base64')}`,
  form: { grant_type: 'refresh_token', refresh_token: 'test-refresh' },
};

for (const redirectUri of [
  'http://127.0.0.1:8888/callback',
  'https://example.com:8443/spotify-mcp/callback',
]) {
  test(`headless login preserves ${redirectUri} through code exchange`, async (t) => {
    const saved = mockConfig(t);
    const config = {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      redirectUri,
    };
    const browser = globalThis.fetch;
    mockHttp(t, [
      {
        ...refreshRequest,
        form: {
          grant_type: 'authorization_code',
          code: 'test-code',
          redirect_uri: redirectUri,
        },
        response: {
          access_token: 'login-access',
          refresh_token: 'login-refresh',
          expires_in: 3600,
        },
      },
    ]);
    const log = t.mock.method(console, 'log', () => {});
    const create = t.mock.method(http, 'createServer');
    const login = authorizeSpotify(config, { host: '127.0.0.1', port: 0 });
    const server = create.mock.calls[0].result;
    t.after(() => server.close());
    await once(server, 'listening');
    const output = log.mock.calls.map((call) => call.arguments[0]);
    const url = new URL(output.find((line) => line.startsWith('https://')));
    assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
    assert.ok(!url.href.includes(config.clientSecret));
    const state = url.searchParams.get('state');
    assert.ok(state);
    const base = `http://127.0.0.1:${server.address().port}`;
    const callback = base + new URL(redirectUri).pathname;
    assert.equal((await browser(`${base}/mcp`)).status, 404);
    for (const query of ['code=random&state=wrong', 'error=access_denied']) {
      assert.equal((await browser(`${callback}?${query}`)).status, 400);
    }
    assert.equal(saved().accessToken, 'test-access');
    const [response] = await Promise.all([
      browser(`${callback}?code=test-code&state=${state}`),
      login,
    ]);
    assert.equal(response.status, 200);
    assert.equal(saved().accessToken, 'login-access');
    assert.equal(saved().refreshToken, 'login-refresh');
    assert.equal(saved().redirectUri, redirectUri);
  });
}

test('headless login rejects non-loopback HTTP callbacks', async () => {
  await assert.rejects(
    authorizeSpotify(
      { redirectUri: 'http://example.com/callback' },
      { host: '127.0.0.1', port: 0 },
    ),
    /HTTPS/,
  );
});

test('malformed login input does not expose credentials in errors', () => {
  assert.throws(() => parseSpotifyConfig('test-secret'), {
    message: 'Failed to parse Spotify configuration. Check the JSON.',
  });
});

for (const mode of ['sdk', 'direct']) {
  test(`${mode} refreshes expired tokens, persists rotation, and uses the new token`, async (t) => {
    const config = mockConfig(t, { expiresAt: 1 });
    const stdout = t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    mockHttp(t, [
      {
        ...refreshRequest,
        response: {
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 3600,
        },
      },
      {
        url: 'me/player/devices',
        authorization: 'Bearer new-access',
        response: { devices: [] },
      },
    ]);
    const before = Date.now();
    const result =
      mode === 'sdk'
        ? await (await createSpotifyApi()).player.getAvailableDevices()
        : await spotifyFetch('me/player/devices');
    assert.deepEqual(result, { devices: [] });
    assert.equal(config().accessToken, 'new-access');
    assert.equal(config().refreshToken, 'new-refresh');
    assert.ok(config().expiresAt >= before + 3600000);
    assert.equal(stdout.mock.callCount(), 0);
  });
}

test('revoked refresh tokens are discarded and request reauthentication', async (t) => {
  const config = mockConfig(t, { expiresAt: 1 });
  mockHttp(t, [
    { ...refreshRequest, status: 400, response: { error: 'invalid_grant' } },
  ]);
  await assert.rejects(
    spotifyFetch('me/player/devices'),
    /invalid_grant.*npm run auth/,
  );
  assert.equal(config().accessToken, undefined);
  assert.equal(config().refreshToken, undefined);
  assert.equal(config().expiresAt, undefined);
});

test('temporary refresh failures preserve credentials for retry', async (t) => {
  const config = mockConfig(t, { expiresAt: 1 });
  mockHttp(t, [
    {
      ...refreshRequest,
      status: 503,
      response: { error: 'temporarily_unavailable' },
    },
  ]);
  await assert.rejects(spotifyFetch('me/player/devices'), /Failed to refresh/);
  assert.equal(config().refreshToken, 'test-refresh');
});

test('concurrent callers share a single token refresh', async (t) => {
  const config = mockConfig(t, { expiresAt: 1 });
  t.mock.method(console, 'error', () => {});
  mockHttp(t, [
    {
      ...refreshRequest,
      response: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
      },
    },
    ...Array.from({ length: 3 }, () => ({
      url: 'me/player/devices',
      authorization: 'Bearer new-access',
      response: { devices: [] },
    })),
  ]);
  const results = await Promise.all([
    spotifyFetch('me/player/devices'),
    spotifyFetch('me/player/devices'),
    createSpotifyApi().then((api) => api.player.getAvailableDevices()),
  ]);
  assert.deepEqual(results, [
    { devices: [] },
    { devices: [] },
    { devices: [] },
  ]);
  assert.equal(config().accessToken, 'new-access');
  assert.equal(config().refreshToken, 'new-refresh');
});

test('a token refreshed by another process is reused instead of refreshed again', async (t) => {
  const config = mockConfig(t, { accessToken: 'stale', expiresAt: 1 });
  let reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path !== configPath) return read(path, ...args);
    reads += 1;
    return JSON.stringify(
      reads === 1
        ? config()
        : {
            ...config(),
            accessToken: 'test-access',
            expiresAt: Date.now() + 3600000,
          },
    );
  });
  mockHttp(t, [{ url: 'me/player/devices', response: { devices: [] } }]);
  assert.deepEqual(await spotifyFetch('me/player/devices'), { devices: [] });
});
