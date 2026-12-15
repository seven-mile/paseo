import path from "node:path";
import type { Page } from "@playwright/test";
import { buildHostSeatRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";

// Swarm fork: /h/<serverId>/seat/<seatId> stands outside any workspace pane. A seat with no
// workspace shows its empty conversation there; a seat with one moves to its workspace tab.

const SWARM = "paseo-swarm";
const BUNDLED_PWA = path.resolve(__dirname, "../../../../plugins/paseo-swarm/pwa/pr-workflow");

interface CreatedSeat {
  id: string;
}

async function reservePlanner(workspace: SeededWorkspace): Promise<CreatedSeat> {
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
  return (await client.invokePluginRpc(SWARM, "swarm.seat.create", {
    projectId,
    name: "planner",
    roleClass: "planner",
    role: "planner",
    provider: "mock/e2e-fast-stream",
  })) as CreatedSeat;
}

function seatTabs(page: Page, seatId: string) {
  return page.getByTestId(`workspace-tab-swarm_seat_${seatId}`).filter({ visible: true });
}

async function expectNoCrash(page: Page) {
  await expect(page.getByTestId("root-error-boundary")).toHaveCount(0);
}

test.describe("Swarm seat route", () => {
  test("first mail from a reserved seat opens its workspace tab, and a cold link returns there", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const workspace = await seedWorkspace({ repoPrefix: "swarm-seat-route-" });
    try {
      const seat = await reservePlanner(workspace);
      const seatRoute = buildHostSeatRoute(getServerId(), seat.id);

      await test.step("a reserved seat shows its empty conversation", async () => {
        await page.goto(seatRoute);
        const screen = page.getByTestId(`swarm-seat-${seat.id}`).filter({ visible: true });
        await expect(screen).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId("swarm-seat-title")).toHaveText("planner");
        await expectNoCrash(page);
      });

      await test.step("its first mail moves to one seat tab with the message", async () => {
        const instruction = "Plan the seat route check";
        const input = page
          .getByTestId(`swarm-seat-${seat.id}`)
          .filter({ visible: true })
          .getByRole("textbox");
        await input.fill(instruction);
        await input.press("Enter");
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        await expect(seatTabs(page, seat.id)).toHaveCount(1);
        const conversation = page.getByTestId(`swarm-seat-${seat.id}`).filter({ visible: true });
        await expect(conversation.getByText(instruction).first()).toBeAttached({
          timeout: 30_000,
        });
        await expectNoCrash(page);
      });

      await test.step("a cold link to the occupied seat lands on that tab", async () => {
        const workspaceUrl = page.url();
        await page.goto(seatRoute);
        await expect(page).toHaveURL(workspaceUrl, { timeout: 30_000 });
        await expect(seatTabs(page, seat.id)).toHaveCount(1);
        await expect(
          page.getByTestId(`swarm-seat-${seat.id}`).filter({ visible: true }),
        ).toBeVisible();
        await expectNoCrash(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});
