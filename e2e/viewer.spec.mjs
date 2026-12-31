import { chromium, expect, test } from "@playwright/test";
import axe from "axe-core";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import ObsidianLauncher from "obsidian-launcher";

const version = "1.16.2";
const file = "Reading list.csv";

async function scan(frame, info, state) {
  await frame.evaluate(axe.source);
  const violations = await frame.evaluate(async () => {
    const results = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return results.violations;
  });
  await writeFile(info.outputPath(state + "-axe.json"), JSON.stringify(violations, null, 2));
  const summary = violations.map(({ id, impact, nodes }) => ({
    id, impact, count: nodes.length, target: nodes[0].target, reason: nodes[0].failureSummary,
  }));
  if (summary.length) console.log(summary);
  expect.soft(summary.filter(v => ["serious", "critical"].includes(v.impact))).toEqual([]);
}

for (const [edition, theme, build] of [["desktop", "light", ".."], ["lite", "dark", "../.mobile-dist"]]) {
  test(`${edition} opens and edits a CSV in Obsidian`, async ({}, info) => {
    const vault = info.outputPath("Library");
    await mkdir(join(vault, ".obsidian"), { recursive: true });
    await copyFile(resolve("../demo-vault", file), join(vault, file));
    await writeFile(join(vault, ".obsidian/appearance.json"), JSON.stringify({
      theme: theme === "dark" ? "obsidian" : "moonstone",
    }));

    const launcher = new ObsidianLauncher();
    const { proc, configDir } = await launcher.launch({
      appVersion: version, installerVersion: version, vault, plugins: [resolve(build)],
      args: ["--remote-debugging-port=0", "--disable-gpu", "--lang=en-US", "--force-device-scale-factor=1"],
      spawnOptions: { stdio: "inherit" },
    });
    let browser, page;
    try {
      const portFile = join(configDir, "DevToolsActivePort");
      await expect.poll(() => readFile(portFile, "utf8").catch(() => ""), { timeout: 30_000 }).toMatch(/^\d+/);
      browser = await chromium.connectOverCDP("http://127.0.0.1:" + parseInt(await readFile(portFile, "utf8"), 10));
      const context = browser.contexts()[0];
      page = context.pages()[0] ?? await context.waitForEvent("page");
      page.on("pageerror", error => console.error(error));
      await page.setViewportSize({ width: 1280, height: 760 });
      await page.locator(`.nav-file-title[data-path="${file}"]`).click({ timeout: 20_000 });
      const iframe = page.locator("iframe.csvzall-view-frame");
      await expect(iframe).toHaveAttribute("title", /Reading list/);
      const viewer = iframe.contentFrame();
      const cell = name => viewer.getByRole("gridcell", { name, exact: true });
      await expect(cell("The Blue Castle")).toBeVisible();
      await expect(viewer.locator("html")).toHaveAttribute("data-csvzall-host-theme", theme);
      await page.locator(".sidebar-toggle-button.mod-left").click();
      await page.mouse.move(650, 21);
      await expect.poll(async () => (await iframe.boundingBox()).width).toBeGreaterThan(1200);
      await expect(page.locator(".notice")).toHaveCount(0);
      const count = await viewer.locator("#record-count").boundingBox();
      const bar = await page.locator(".status-bar").boundingBox();
      expect.soft(count.y + count.height).toBeLessThanOrEqual(bar.y);
      await expect.soft(page).toHaveScreenshot(`${edition}-library.png`);
      const frame = await (await iframe.elementHandle()).contentFrame();
      await scan(frame, info, "library");

      await cell("The Blue Castle").click();
      await page.keyboard.press("ArrowRight");
      await expect(cell("L. M. Montgomery")).toBeFocused();
      await page.keyboard.press("Enter");
      const input = viewer.locator(".ag-cell-inline-editing input");
      await expect(input).toBeFocused();
      await input.fill("Lucy Maud Montgomery");
      await page.mouse.move(650, 21);
      if (edition === "lite") {
        await expect.soft(page).toHaveScreenshot("lite-edit.png");
        await scan(frame, info, "edit");
      }
      await input.press("Escape");
      await expect(cell("L. M. Montgomery")).toBeFocused();

      if (edition === "desktop") {
        await viewer.getByRole("button", { name: "SQLite query" }).click();
        const sql = viewer.getByRole("textbox", { name: /SQLite query/ });
        await sql.fill("SELECT Title, Author, Pages FROM data\nWHERE CAST(Status AS TEXT) = 'Finished'\nORDER BY CAST(Pages AS INTEGER) DESC;");
        await sql.press("Control+Enter");
        await expect(viewer.locator("#sql-grid").getByRole("gridcell").first()).toHaveText("Jane Eyre");
        await page.mouse.move(650, 21);
        await expect.soft(page).toHaveScreenshot("desktop-query.png");
        await scan(frame, info, "query");
      }
    } catch (error) {
      if (page && !page.isClosed()) {
        await page.screenshot({ path: info.outputPath("failure.png") });
      }
      throw error;
    } finally {
      await browser?.close();
      proc.kill();
    }
  });
}
