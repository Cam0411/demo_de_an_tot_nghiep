import { defineConfig, devices } from '@playwright/test';

// End-to-end tests of the built dashboard (vite preview) with a mocked /api (e2e/mock-api.js):
// no backend, MySQL or BigQuery needed.
//
//   npm run e2e:install     # once: download Chromium for Playwright
//   npm run e2e:update      # first run on a machine / after an intended UI change: (re)create reference screenshots
//   npm run e2e             # run; fails when the UI differs from the reference screenshots
//
// Reference screenshots are per OS (fonts render differently), so create them on the machine that runs the tests.
// PW_CHROMIUM_PATH lets you use an installed Chrome instead of the downloaded Chromium.
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled', caret: 'hide' },
  },
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    viewport: { width: 1360, height: 900 },
    trace: 'retain-on-failure',
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
  },
  projects: [
    { name: 'light', use: { ...devices['Desktop Chrome'], viewport: { width: 1360, height: 900 }, colorScheme: 'light' } },
    { name: 'dark', use: { ...devices['Desktop Chrome'], viewport: { width: 1360, height: 900 }, colorScheme: 'dark' }, grep: /@screenshot/ },
  ],
  webServer: {
    command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
