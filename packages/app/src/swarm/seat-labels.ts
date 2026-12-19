import type { Agent } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

// Swarm labels every agent it starts with the seat it holds or held. The person talks to the seat,
// so the app opens the seat's tab for such an agent instead of the agent's own.
const SEAT_ID_LABEL = "paseo-swarm.seat-id";
// On an agent that runs on a connected host, the host that keeps its seat's swarm. The seat, its
// mail and its controls live there; this host only runs the agent.
const ROSTER_SERVER_LABEL = "paseo-swarm.roster-server-id";

export function seatIdOfAgent(agent: Partial<Pick<Agent, "labels">>): string | null {
  const seatId = agent.labels?.[SEAT_ID_LABEL]?.trim();
  return seatId ? seatId : null;
}

// The seat tab that shows the agent, naming the host that keeps the seat when it is another one.
export function seatTargetOfAgent(
  agent: Partial<Pick<Agent, "labels">>,
): Extract<WorkspaceTabTarget, { kind: "swarm_seat" }> | null {
  const seatId = seatIdOfAgent(agent);
  if (!seatId) return null;
  const rosterServerId = agent.labels?.[ROSTER_SERVER_LABEL]?.trim();
  return rosterServerId
    ? { kind: "swarm_seat", seatId, rosterServerId }
    : { kind: "swarm_seat", seatId };
}

// The seat's agents that only its tab shows. Closing the seat tab hides them, so it stays closed
// until another agent takes the seat. An agent with its own tab open stays visible, or hiding it
// would close that tab too.
export function agentsShownOnlyBySeatTab(input: {
  agents: Iterable<Pick<Agent, "id" | "labels">>;
  seatId: string;
  openAgentIds: ReadonlySet<string>;
}): string[] {
  const agentIds: string[] = [];
  for (const agent of input.agents) {
    if (seatIdOfAgent(agent) === input.seatId && !input.openAgentIds.has(agent.id)) {
      agentIds.push(agent.id);
    }
  }
  return agentIds;
}
