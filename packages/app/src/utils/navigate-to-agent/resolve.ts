import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { NavigateToWorkspaceInput } from "@/stores/navigation-active-workspace-store";

export interface NavigateToAgentInput {
  serverId: string;
  agentId: string;
  // Used as the workspace target when the agent is not yet in the session store
  // (cold deep-links). Otherwise the workspace is read from the store.
  workspaceId?: string | null;
  pin?: boolean;
  /** Opens the agent with its composer, where a compact layout would show a sheet without one. */
  asTab?: boolean;
  /**
   * Swarm fork: opens a seat's agent in its own tab instead of the seat. Only for a deliberate
   * look at the agent itself; every other way to an agent goes to the seat it holds or held.
   */
  asAgent?: boolean;
}

export interface AgentNavTarget {
  agentWorkspaceId: string | null | undefined;
  // Swarm fork: the seat the agent holds or held, whose conversation it is part of.
  seatId?: string | null;
}

export interface NavigateToAgentDeps {
  readAgentNavTarget: (input: { serverId: string; agentId: string }) => AgentNavTarget;
  navigateToHostAgent: (route: string) => void;
  navigateToWorkspace: (input: NavigateToWorkspaceInput) => string;
}

export function resolveNavigateToAgent(
  input: NavigateToAgentInput,
  deps: NavigateToAgentDeps,
): string {
  const navTarget = deps.readAgentNavTarget({ serverId: input.serverId, agentId: input.agentId });
  const workspaceId = normalizeWorkspaceOpaqueId(navTarget.agentWorkspaceId ?? input.workspaceId);

  if (!workspaceId) {
    const route = buildHostAgentDetailRoute(input.serverId, input.agentId);
    deps.navigateToHostAgent(route);
    return route;
  }

  return deps.navigateToWorkspace({
    serverId: input.serverId,
    workspaceId,
    target:
      navTarget.seatId && !input.asAgent
        ? { kind: "swarm_seat", seatId: navTarget.seatId }
        : { kind: "agent", agentId: input.agentId },
    pin: input.pin,
    asTab: input.asTab,
  });
}
