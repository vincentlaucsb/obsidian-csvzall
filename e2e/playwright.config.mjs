import { defineConfig } from "@playwright/test";

export default defineConfig({
  workers: 1,
  timeout: 120_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: { animations: "disabled", caret: "hide", maxDiffPixels: 80 },
  },
  use: { actionTimeout: 10_000 },
  forbidOnly: !!process.env.CI,
  outputDir: "../.test-build/playwright",
  snapshotPathTemplate: "{testDir}/screenshots/{arg}{ext}",
  updateSnapshots: "none",
});
