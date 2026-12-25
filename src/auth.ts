#!/usr/bin/env node

import { text } from 'node:stream/consumers';
import { authorizeSpotify, parseSpotifyConfig } from './utils.js';

try {
  console.log('Starting Spotify authentication flow...');
  if (process.argv.includes('--docker')) {
    // Read credentials over stdin, keeping them out of the image and Docker
    // environment. Only a successful exchange replaces the volume's config.
    const config = parseSpotifyConfig(await text(process.stdin));
    await authorizeSpotify(config, { host: '0.0.0.0', port: 8888 });
  } else {
    await authorizeSpotify();
  }
  console.log('Authentication completed successfully!');
  process.exit(0);
} catch (error) {
  console.error('Authentication failed:', error);
  process.exit(1);
}
