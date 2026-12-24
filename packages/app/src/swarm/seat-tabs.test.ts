import { describe, expect, it } from "vitest";
import type { WorkspaceAgentVisibility } from "@/workspace-tabs/agent-visibility";
import {
  describeAwaitedAgents,
  forgetRestoredSeats,
  retiredSeatTabsToClear,
  withoutRetiredSeats,
} from "./seat-tabs";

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

describe("awaited agents", () => {
  it("finds an awaited agent whether it arrives active or as an archived detail", () => {
    const labeled = (id: string) =>
      ({ id, workspaceId: "ws-1", labels: { "paseo-swarm.seat-id": "seat-dev" } }) as never;
    const awaiting = {
      "server-1:active": true,
      "server-1:archived": true,
      "server-2:x": true,
    } as const;
    const session = {
      agents: new Map([["active", labeled("active")]]),
      agentDetails: new Map([["archived", labeled("archived")]]),
    };
    expect(describeAwaitedAgents(session, "server-1", awaiting).split("\n")).toEqual([
      "active\tseat-dev\tws-1",
      "archived\tseat-dev\tws-1",
    ]);
    expect(describeAwaitedAgents(session, "server-1", {})).toBe("");
  });
});
