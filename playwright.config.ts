import { defineConfig, devices } from '@playwright/test'

/**
 * Playwright config for EqualLoud E2E.
 *
 * Splits normal E2E from `autoplay-strict.spec.ts`, which launches Chromium
 * under `--autoplay-policy=document-user-activation-required`.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false, // extensions share one persistent context; no parallelism
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'e2e-report' }]],
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 10_000,
  },
  projects: [
    {
      name: 'chromium-extension',
      testIgnore: /autoplay-strict\.spec\.ts/,
      use: {
        channel: 'chromium',
        headless: true,
        ...devices['Desktop Chrome'],
      },
    },
    {
      name: 'chromium-strict-autoplay',
      testMatch: /autoplay-strict\.spec\.ts/,
      use: {
        channel: 'chromium',
        headless: true,
        strictAutoplay: true,
        ...devices['Desktop Chrome'],
      },
    },
  ],
})
