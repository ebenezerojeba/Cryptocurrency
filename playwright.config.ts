import { defineConfig } from "@playwright/test";

// Uses the installed Microsoft Edge, so no browser download is needed. Override with PW_CHANNEL.
export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  reporter: "line",
  use: { baseURL: "http://127.0.0.1:3100", channel: process.env.PW_CHANNEL ?? "msedge", trace: "off" },
  projects: [
    { name: "phone", use: { viewport: { width: 360, height: 740 }, hasTouch: true } },
    { name: "tablet", use: { viewport: { width: 820, height: 1180 }, hasTouch: true } },
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
  ],
  webServer: {
    command: "node e2e/server.ts",
    url: "http://127.0.0.1:3100/login",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
