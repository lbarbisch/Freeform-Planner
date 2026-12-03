import { defineConfig } from '@playwright/test';

/** End-to-end tests drive the desktop app itself (Electron), started from the production build
 * (`npm run build`) or, with FFP_E2E_EXECUTABLE, a packaged app. See tests/e2e/fixtures.ts. */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: {
    timeout: 15_000,
    toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' },
  },
  // every test starts its own app with its own data folder
  fullyParallel: true,
  workers: process.env.CI ? 2 : undefined,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : [['list']],
  // one baseline per OS: font rendering differs between platforms
  snapshotPathTemplate: '{testDir}/__screenshots__/{platform}/{testFilePath}/{arg}{ext}',
  use: {
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'electron' }],
});
