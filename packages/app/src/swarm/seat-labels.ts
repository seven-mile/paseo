import type { Agent } from "@/stores/session-store";

// Swarm labels every agent it starts with the seat it holds or held. The person talks to the seat,
// so the app opens the seat's tab for such an agent instead of the agent's own.
const SEAT_ID_LABEL = "paseo-swarm.seat-id";

export function seatIdOfAgent(agent: Partial<Pick<Agent, "labels">>): string | null {
  const seatId = agent.labels?.[SEAT_ID_LABEL]?.trim();
  return seatId ? seatId : null;
}
