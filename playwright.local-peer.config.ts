import { defineConfig } from '@playwright/test';

/**
 * Runs the tests against a dev server you started yourself on a local PeerJS
 * server (VITE_PEER_HOST=localhost …), with BASE_URL pointing at it. Chromium
 * hides local addresses behind mDNS names this machine may not resolve, so
 * that's switched off to let two test pages connect directly.
 */
export default defineConfig({
  testDir: 'tests',
  timeout: 90_000,
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:8000',
    screenshot: 'only-on-failure',
    launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-gpu', '--disable-extensions', '--renderer-process-limit=2'] },
  },
});
