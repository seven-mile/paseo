import { router, type Href } from "expo-router";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { seatIdOfAgent } from "@/swarm/seat-labels";
import { seatAgentKey, seatSeenKey, useSeatViewed } from "@/swarm/seat-seen-store";
import { resolveNavigateToAgent, type NavigateToAgentInput } from "./resolve";

export type { NavigateToAgentInput } from "./resolve";

export function navigateToAgent(input: NavigateToAgentInput): string {
  const session = useSessionStore.getState().sessions[input.serverId];
  const agent = session?.agents.get(input.agentId) ?? session?.agentDetails.get(input.agentId);
  const seatId = agent ? seatIdOfAgent(agent) : null;
  // Swarm fork: a seat's agent opens as its seat, on the occupant the person followed. An agent
  // this client does not know yet opens as itself until its seat label arrives.
  if (!input.asAgent) {
    const viewed = useSeatViewed.getState();
    if (seatId) viewed.setViewed(seatSeenKey(input.serverId, seatId), input.agentId);
    else if (!agent) viewed.awaitSeat(input.serverId, input.agentId);
  } else {
    useSeatViewed.getState().settle(seatAgentKey(input.serverId, input.agentId));
  }
  return resolveNavigateToAgent(input, {
    readAgentNavTarget: () => ({ agentWorkspaceId: agent?.workspaceId, seatId }),
    navigateToHostAgent: (route) => {
      router.navigate(route as Href);
    },
    navigateToWorkspace,
  });
}
