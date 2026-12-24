import path from "node:path";
import type { Page } from "@playwright/test";
import { buildHostAgentDetailRoute, buildHostSeatRoute } from "@/utils/host-routes";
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
  name: string;
  qualifiedName?: string;
}

// Tests share a daemon, and a seat name must be unique across its swarms.
async function createSupervisor(
  workspace: SeededWorkspace,
  names = { planner: "planner", supervisor: "builder" },
): Promise<CreatedSeat> {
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
    name: names.planner,
    roleClass: "planner",
    role: "planner",
    provider: "mock/e2e-fast-stream",
  });
  return (await client.invokePluginRpc(SWARM, "swarm.seat.create", {
    projectId,
    name: names.supervisor,
    roleClass: "supervisor",
    role: "supervisor",
    reportsTo: names.planner,
    provider: "mock/e2e-fast-stream",
    workspaceId: workspace.workspaceId,
  })) as CreatedSeat;
}

// Reads the agent that holds a seat now, or null before its first message starts one.
function seatOccupant(client: SeededWorkspace["client"]) {
  return (seatId: string) => async () => {
    const read = (await client.invokePluginRpc(SWARM, "swarm.seat.read", { seatId })) as {
      data: { seat: { paseoAgentId: string | null } | null };
    };
    return read.data.seat?.paseoAgentId ?? null;
  };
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

  // The seat is the conversation the person keeps: its tab, its close, and its unsent draft
  // belong to the seat, whichever agent holds it, and retirement takes the tab away.
  test("seat tabs follow the seat through replacement and retirement", async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const workspace = await seedWorkspace({ repoPrefix: "swarm-seat-lifecycle-" });
    try {
      const builder = await createSupervisor(workspace, { planner: "lead", supervisor: "maker" });
      const { client } = workspace;
      const helper = (await client.invokePluginRpc(SWARM, "swarm.seat.create", {
        projectId: workspace.projectId,
        name: "helper",
        roleClass: "supervisor",
        role: "supervisor",
        reportsTo: "lead",
        provider: "mock/e2e-fast-stream",
        workspaceId: workspace.workspaceId,
      })) as CreatedSeat;
      const occupant = seatOccupant(client);
      // Seats are referred to by their qualified name, such as "planner.builder".
      const ref = (seat: CreatedSeat) => seat.qualifiedName ?? seat.name;
      const replace = async (name: string) => {
        await client.invokePluginRpc(SWARM, "swarm.seat.reset", { seats: [name] });
        await client.invokePluginRpc(SWARM, "swarm.message.send", {
          senderName: "lead",
          recipientName: name,
          body: "Carry on",
        });
      };
      const composer = (seatId: string) =>
        page.getByTestId(`swarm-seat-${seatId}`).filter({ visible: true }).getByRole("textbox");

      for (const seat of [builder, helper]) {
        await page.goto(buildHostSeatRoute(getServerId(), seat.id));
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        await expect(composer(seat.id)).toBeVisible({ timeout: 30_000 });
        await composer(seat.id).fill(`Start ${seat.id}`);
        await composer(seat.id).press("Enter");
        await expect.poll(occupant(seat.id)).not.toBeNull();
      }
      await expect(seatTab(page, builder.id)).toHaveCount(1);
      await expect(seatTab(page, helper.id)).toHaveCount(1);

      await test.step("a closed seat tab stays closed when a new agent takes the seat", async () => {
        const firstHelper = await occupant(helper.id)();
        await seatTab(page, helper.id).first().click({ button: "right" });
        await page.getByTestId(`workspace-tab-context-swarm_seat_${helper.id}-close`).click();
        await expect(seatTab(page, helper.id)).toHaveCount(0);
        await replace(ref(helper));
        await expect.poll(occupant(helper.id), { timeout: 60_000 }).not.toBe(firstHelper);
        await page.reload();
        await expect(seatTab(page, builder.id)).toHaveCount(1, { timeout: 30_000 });
        await expect(seatTab(page, helper.id)).toHaveCount(0);
      });

      let firstBuilder: string | null = null;
      await test.step("an unsent draft stays through a handover", async () => {
        await seatTab(page, builder.id).first().click();
        await expect(composer(builder.id)).toBeVisible({ timeout: 30_000 });
        await composer(builder.id).fill("Half-written thought");
        firstBuilder = await occupant(builder.id)();
        await replace(ref(builder));
        await expect.poll(occupant(builder.id), { timeout: 60_000 }).not.toBe(firstBuilder);
        await expect(page.getByTestId("swarm-seat-handover").filter({ visible: true })).toBeVisible(
          {
            timeout: 30_000,
          },
        );
        await expect(composer(builder.id)).toHaveText("Half-written thought");
        await capture(page, "seat-draft-after-handover");
      });

      await test.step("a link to an occupant opens the seat on that occupant", async () => {
        const current = await occupant(builder.id)();
        const earlier = firstBuilder ?? "";
        await page.goto(buildHostAgentDetailRoute(getServerId(), earlier));
        await expect(page.getByTestId("swarm-seat-past").filter({ visible: true })).toBeVisible({
          timeout: 30_000,
        });
        await expect(seatTab(page, builder.id)).toHaveCount(1);
        // Following the current occupant while reading an earlier one returns to the live seat.
        await page.goto(buildHostAgentDetailRoute(getServerId(), current ?? ""));
        await expect(composer(builder.id)).toHaveText("Half-written thought", { timeout: 30_000 });
        await expect(page.getByTestId("swarm-seat-past")).toHaveCount(0);
      });

      await test.step("retirement clears a background seat tab and keeps the one on screen", async () => {
        await page.goto(buildHostSeatRoute(getServerId(), helper.id));
        await expect(seatTab(page, helper.id)).toHaveCount(1, { timeout: 30_000 });
        await seatTab(page, builder.id).first().click();
        await client.invokePluginRpc(SWARM, "swarm.seat.retire", { seat: ref(helper) });
        await expect(seatTab(page, helper.id)).toHaveCount(0, { timeout: 30_000 });

        await client.invokePluginRpc(SWARM, "swarm.seat.retire", { seat: ref(builder) });
        await expect(page.getByTestId("swarm-seat-retired").filter({ visible: true })).toBeVisible({
          timeout: 30_000,
        });
        await expect(seatTab(page, builder.id)).toHaveCount(1);
        await capture(page, "seat-retired");
        // An earlier transcript of a retired seat explains the retirement too.
        await page.goto(buildHostAgentDetailRoute(getServerId(), firstBuilder ?? ""));
        const past = page.getByTestId("swarm-seat-past").filter({ visible: true });
        await expect(past).toContainText("This seat is retired", { timeout: 30_000 });
        await expect(past.getByTestId("swarm-seat-current")).toContainText("latest");
        await past.getByTestId("swarm-seat-current").click();
        await expect(
          page.getByTestId("swarm-seat-retired").filter({ visible: true }),
        ).toBeVisible();
        await seatTab(page, builder.id).first().click({ button: "right" });
        await expect(
          page.getByTestId(`workspace-tab-context-swarm_seat_${builder.id}-copy-agent-id`),
        ).toBeVisible();
        await expect(
          page.getByTestId(`workspace-tab-context-swarm_seat_${builder.id}-reload-agent`),
        ).toHaveCount(0);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});
