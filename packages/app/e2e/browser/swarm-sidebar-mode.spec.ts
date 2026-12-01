import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { seedWorkspace } from "../support/helpers/seed-client";

// Swarm fork: the Classical/Swarm switch lives in one header row above the sidebar list.

function modeSwitch(page: Page): Locator {
  return page.getByTestId("swarm-sidebar-mode").filter({ visible: true }).first();
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

test.describe("Swarm sidebar mode switch", () => {
  test("is reachable on a sidebar with no projects", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-project-empty-state").first()).toBeVisible();
    await expect(modeSwitch(page)).toBeVisible();
    await modeSwitch(page).getByText("Swarm", { exact: true }).click();
    await expect(page.getByTestId("swarm-sidebar-list").first()).toBeVisible();
  });

  test("stays in place when the sidebar changes mode", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "swarm-sidebar-mode-" });
    try {
      await page.setViewportSize({ width: 1280, height: 720 });
      await gotoAppShell(page);
      await expect(page.locator('[data-testid^="sidebar-project-row-"]').first()).toBeVisible();
      const classical = await boxOf(modeSwitch(page));

      await modeSwitch(page).getByText("Swarm", { exact: true }).click();
      await expect(page.getByTestId("swarm-sidebar-list").first()).toBeVisible();
      expect(await boxOf(modeSwitch(page))).toEqual(classical);

      await modeSwitch(page).getByText("Classical", { exact: true }).click();
      await expect(page.locator('[data-testid^="sidebar-project-row-"]').first()).toBeVisible();
      expect(await boxOf(modeSwitch(page))).toEqual(classical);
    } finally {
      await workspace.cleanup();
    }
  });
});
