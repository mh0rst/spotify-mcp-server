# Private Spotify MCP for a Docker agent

Use [compose.private.yaml](../compose.private.yaml) for one Spotify account and
an agent that supports **Streamable HTTP**. The server handles Spotify login
and token refresh. The agent connects to `http://spotify-mcp:3000/mcp`.

**Network membership grants control of your Spotify account.** This setup has
no per-request MCP authentication. Keep the dedicated `spotify-agent` bridge
limited to these two containers and trust the Docker host. Never publish port
3000 or proxy `/mcp`. The bridge allows outgoing HTTPS to Spotify.

## 1. Prepare the host

Use a current Docker Engine (28+ for loopback port isolation) with the Compose
plugin, and a Spotify Premium account. If the project is already on the server,
skip the copy. Otherwise, from this checkout on your computer, replace
`user@server` with your SSH destination:

```sh
ssh user@server 'mkdir -p ~/spotify-mcp'
scp -r Dockerfile .dockerignore compose.private.yaml LICENSE package.json package-lock.json tsconfig.json spotify-config.example.json src user@server:spotify-mcp/
```

In the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard/),
create or edit a Web API app. Register exactly **`http://127.0.0.1:8888/callback`**
and save. Spotify redirects your browser, so an SSH tunnel from that computer
is enough. You can leave public DNS, nginx and firewall rules unchanged.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:8888:127.0.0.1:8888 user@server
```

In that SSH session, from the project directory:

```sh
cd ~/spotify-mcp
docker network create spotify-agent
if [ ! -e spotify-config.json ]; then
  install -m 600 spotify-config.example.json spotify-config.json
fi
nano spotify-config.json
```

Create the bridge once. Put the app's client ID and secret in the JSON file.
Keep this file private and check that `redirectUri` matches the dashboard.

## 2. Sign in and start the service

```sh
docker compose -f compose.private.yaml run --build --rm --service-ports -T login < spotify-config.json
```

Open the printed Spotify link on the computer running the SSH tunnel. Approve
access within ten minutes and wait for the command to report success. The
temporary login container publishes only `127.0.0.1:8888` on the server and
exits after login. You can close the tunnel after this step.

```sh
docker compose -f compose.private.yaml up -d --build --wait
docker compose -f compose.private.yaml ps
```

Expect `healthy`. `3000/tcp` by itself is container metadata; there should be
no `->3000` host mapping. Always use `-f compose.private.yaml` here. Plain
`docker compose up` starts the separate client-managed OAuth deployment.

## 3. Connect the agent

Merge the following into the **agent's** Compose file. Replace `agent` with
its service name and keep its existing networks. Include `default` if the
agent previously used the implicit default network.

```yaml
services:
  agent:
    networks:
      - default
      - spotify-agent

networks:
  spotify-agent:
    external: true
```

Configure the agent's MCP client for Streamable HTTP, with no OAuth or extra
headers. For clients using `mcpServers`, a typical entry is:

```json
{
  "mcpServers": {
    "spotify": {
      "type": "streamable-http",
      "url": "http://spotify-mcp:3000/mcp"
    }
  }
}
```

Client configuration keys vary. If the agent uses an outbound HTTP proxy,
add `spotify-mcp` to its `NO_PROXY` list. From the agent stack's directory,
run `docker compose up -d agent` with the actual service name. Check
`docker network inspect spotify-agent` for the two containers. Ask the agent
to call `getAvailableDevices` to verify Spotify access without changing playback.
An empty device list is a valid response.

## Maintenance

- The service restarts with Docker. The named `spotify-data` volume holds the
  app credentials and tokens, including rotated refresh tokens. The input JSON
  stays unchanged. Protect the volume and any backups; `down -v` deletes it.
- The health check verifies the listener and stored tokens locally. If Spotify
  revokes or expires the refresh token, run
  `docker compose -f compose.private.yaml stop spotify-mcp`, then repeat step 2
  with the tunnel open. Keep a single server instance writing to this volume.
- After updating the source, repeat `docker compose -f compose.private.yaml up -d --build --wait`.

## Optional: use an existing TLS nginx listener for login

If SSH forwarding is unavailable, register an HTTPS redirect such as
`https://example.com:8443/spotify-mcp/callback` in Spotify and set the same
`redirectUri` in the input JSON, substituting your hostname. Use the same
login command. While signing in, add **only this exact location** to the
host's existing TLS `server` block:

```nginx
location = /spotify-mcp/callback {
    access_log off;
    limit_except GET { deny all; }
    proxy_pass http://127.0.0.1:8888/spotify-mcp/callback;
}
```

Run `sudo nginx -t` and then `sudo systemctl reload nginx`. This makes the
callback public during login. Avoid logging its query string, which contains
the authorization code. Remove the location and test and reload nginx again
after login, so future uses of port 8888 stay private.
