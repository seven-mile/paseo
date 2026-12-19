import path from "node:path";
import type { Page } from "@playwright/test";
import { buildHostSeatRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";

// Swarm fork: a supervisor's seat works like the workspace and agent it stands for. Its sidebar row
// is the workspace row, with that row's git details and menu; its tab offers the agent's actions,
// and a closed seat tab stays closed after a reload, as a closed agent tab does.

const SWARM = "paseo-swarm";
const BUNDLED_PWA = path.resolve(__dirname, "../../../../plugins/paseo-swarm/pwa/pr-workflow");
const SCREENSHOTS = process.env.SWARM_PARITY_SCREENSHOTS;

interface CreatedSeat {
  id: string;
}

async function createSupervisor(workspace: SeededWorkspace): Promise<CreatedSeat> {
  const { client, projectId } = workspace;
  // The built-in plugin can still be compiling when the worker daemon first answers.
  await expect
    .poll(
      async () => {
        try {
          await client.invokePluginRpc(SWARM, "swarm.pwa_source.set", {
            path: BUNDLED_PWA,
            projectId,
          });
          return "ready";
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      { timeout: 60_000 },
    )
    .toBe("ready");
  await client.invokePluginRpc(SWARM, "swarm.seat.create", {
    projectId,
    name: "planner",
    roleClass: "planner",
    role: "planner",
    provider: "mock/e2e-fast-stream",
  });
  return (await client.invokePluginRpc(SWARM, "swarm.seat.create", {
    projectId,
    name: "builder",
    roleClass: "supervisor",
    role: "supervisor",
    reportsTo: "planner",
    provider: "mock/e2e-fast-stream",
    workspaceId: workspace.workspaceId,
  })) as CreatedSeat;
}

function seatTab(page: Page, seatId: string) {
  return page.getByTestId(`workspace-tab-swarm_seat_${seatId}`).filter({ visible: true });
}

async function capture(page: Page, name: string) {
  if (!SCREENSHOTS) return;
  await page.screenshot({ path: path.join(SCREENSHOTS, `${name}.png`) });
}

test.describe("Swarm seat native parity", () => {
  test("supervisor row, seat tab menu, and closed seat tab", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const workspace = await seedWorkspace({ repoPrefix: "swarm-native-parity-" });
    try {
      const seat = await createSupervisor(workspace);
      const workspaceKey = `${getServerId()}:${workspace.workspaceId}`;

      await test.step("the seat's first mail opens its tab", async () => {
        await page.goto(buildHostSeatRoute(getServerId(), seat.id));
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        const input = page
          .getByTestId(`swarm-seat-${seat.id}`)
          .filter({ visible: true })
          .getByRole("textbox");
        await expect(input).toBeVisible({ timeout: 30_000 });
        await input.fill("Start building");
        await input.press("Enter");
        await expect(seatTab(page, seat.id)).toHaveCount(1);
      });

      await test.step("the supervisor row is its workspace row", async () => {
        await page.getByTestId("swarm-sidebar-mode").getByText("Swarm", { exact: true }).click();
        const row = page.getByTestId(`swarm-agent-row-${seat.id}`).filter({ visible: true });
        await expect(row).toBeVisible({ timeout: 30_000 });
        await expect(row).toContainText("builder");
        await row.hover();
        await capture(page, "supervisor-row");
        await row.click({ button: "right" });
        await expect(
          page.getByTestId(`sidebar-workspace-menu-copy-path-${workspaceKey}`),
        ).toBeVisible();
        await expect(
          page.getByTestId(`sidebar-workspace-menu-archive-${workspaceKey}`),
        ).toBeVisible();
        await capture(page, "supervisor-row-menu");
        await page.keyboard.press("Escape");
      });

      await test.step("the roster card names states in words", async () => {
        // The row's hover actions must leave the team control reachable.
        await page.getByTestId(`swarm-agent-row-${seat.id}`).first().hover();
        await page.getByLabel("Open builder team").first().hover();
        const entry = page.getByTestId(`swarm-roster-agent-${seat.id}`);
        await expect(entry).toBeVisible();
        await expect(entry).not.toContainText("agentList.");
        await capture(page, "roster-card");
        await page.mouse.move(640, 400);
      });

      await test.step("the seat tab offers its agent's actions", async () => {
        await seatTab(page, seat.id).first().click({ button: "right" });
        const reload = page.getByTestId(`workspace-tab-context-swarm_seat_${seat.id}-reload-agent`);
        await expect(reload).toBeVisible({ timeout: 30_000 });
        await capture(page, "seat-tab-menu");
        await page.getByTestId(`workspace-tab-context-swarm_seat_${seat.id}-close`).click();
        await expect(seatTab(page, seat.id)).toHaveCount(0);
      });

      await test.step("a closed seat tab stays closed after a reload", async () => {
        await page.reload();
        await expect(page.getByTestId(`swarm-agent-row-${seat.id}`).first()).toBeVisible({
          timeout: 30_000,
        });
        // The roster reads the seat's agent from the same session the workspace's tabs reconcile
        // against, so once it shows the agent's state the tabs have seen that agent too.
        await page.getByLabel("Open builder team").first().hover();
        await expect(page.getByTestId(`swarm-roster-agent-${seat.id}`)).not.toContainText(
          "Not started",
        );
        await expect(seatTab(page, seat.id)).toHaveCount(0);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});
