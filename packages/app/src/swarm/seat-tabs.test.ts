import { describe, expect, it } from "vitest";
import type { WorkspaceAgentVisibility } from "@/workspace-tabs/agent-visibility";
import { forgetRestoredSeats, retiredSeatTabsToClear, withoutRetiredSeats } from "./seat-tabs";

const visibility: WorkspaceAgentVisibility = {
  activeAgentIds: new Set(["dev-1", "lead-1", "plain"]),
  autoOpenAgentIds: new Set(["dev-1", "lead-1", "plain"]),
  autoOpenTargetByAgentId: new Map([
    ["dev-1", { kind: "swarm_seat", seatId: "seat-dev" }],
    ["lead-1", { kind: "swarm_seat", seatId: "seat-lead" }],
  ]),
  foreignAgentIds: new Set(),
};

describe("seat tabs", () => {
  it("stops opening a retired seat's tab and keeps its agent active", () => {
    const next = withoutRetiredSeats(visibility, new Set(["seat-lead"]));
    expect([...next.autoOpenAgentIds]).toEqual(["lead-1", "plain"]);
    expect([...next.autoOpenTargetByAgentId.keys()]).toEqual(["lead-1"]);
    expect(next.activeAgentIds).toBe(visibility.activeAgentIds);
  });

  it("treats every seat as live until the roster loads", () => {
    expect(withoutRetiredSeats(visibility, null)).toBe(visibility);
    expect(withoutRetiredSeats(visibility, new Set(["seat-dev", "seat-lead"]))).toBe(visibility);
  });

  it("clears a retired seat's background tabs and keeps the one on screen", () => {
    const seatTab = (seatId: string) => ({
      tabId: `swarm_seat_${seatId}`,
      target: { kind: "swarm_seat" as const, seatId },
    });
    expect(
      retiredSeatTabsToClear({
        tabs: [seatTab("seat-dev"), seatTab("seat-qa"), seatTab("seat-lead")],
        visibleTabIds: new Set(["swarm_seat_seat-qa"]),
        retiredSeatIds: new Set(["seat-dev", "seat-qa"]),
      }),
    ).toEqual(["swarm_seat_seat-dev"]);
  });
});

describe("retirement memory", () => {
  it("forgets a restored seat, so its next retirement clears its tabs again", () => {
    const handled = new Set(["ws-1:seat-dev", "ws-1:seat-qa", "ws-2:seat-dev"]);
    forgetRestoredSeats(handled, "ws-1", new Set(["seat-dev"]));
    expect([...handled]).toEqual(["ws-1:seat-qa", "ws-2:seat-dev"]);
  });
});
