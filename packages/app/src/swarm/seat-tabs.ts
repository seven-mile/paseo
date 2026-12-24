import { useEffect, useMemo } from "react";
import { useInstalledPlugin } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import { collectAllPanes, collectAllTabs, type SplitNode } from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceAgentVisibility } from "@/workspace-tabs/agent-visibility";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import { seatIdOfAgent } from "./seat-labels";
import { seatAgentKey, seatSeenKey, useSeatViewed } from "./seat-seen-store";
import { readSwarmSeat, useLiveSeatIds } from "./roster";

// Swarm fork: how a workspace's seat tabs follow their seats. The seat is the conversation the
// person keeps: its tab opens on its own while the seat is live, an explicit close holds for the
// seat (see closedTabIdsByWorkspace), and a retired seat stops opening and leaves the tab bar.

// A retired seat's agents stay active, so a tab opened by hand keeps showing their history, but
// they no longer open the seat's tab. Until the roster loads every seat counts as live.
export function withoutRetiredSeats(
  visibility: WorkspaceAgentVisibility,
  liveSeatIds: ReadonlySet<string> | null,
): WorkspaceAgentVisibility {
  if (!liveSeatIds) return visibility;
  const retiredAgentIds = new Set<string>();
  for (const [agentId, target] of visibility.autoOpenTargetByAgentId) {
    if (target.kind === "swarm_seat" && !liveSeatIds.has(target.seatId)) {
      retiredAgentIds.add(agentId);
    }
  }
  if (retiredAgentIds.size === 0) return visibility;
  const autoOpenTargetByAgentId = new Map(visibility.autoOpenTargetByAgentId);
  for (const agentId of retiredAgentIds) autoOpenTargetByAgentId.delete(agentId);
  return {
    ...visibility,
    autoOpenAgentIds: new Set(
      [...visibility.autoOpenAgentIds].filter((agentId) => !retiredAgentIds.has(agentId)),
    ),
    autoOpenTargetByAgentId,
  };
}

// The seat tabs to clear when their seats retire: each one not on screen in a pane. The one the
// person is reading stays as read-only history until they close it.
export function retiredSeatTabsToClear(input: {
  tabs: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>;
  visibleTabIds: ReadonlySet<string>;
  retiredSeatIds: ReadonlySet<string>;
}): string[] {
  return input.tabs.flatMap((tab) =>
    tab.target.kind === "swarm_seat" &&
    input.retiredSeatIds.has(tab.target.seatId) &&
    !input.visibleTabIds.has(tab.tabId)
      ? [tab.tabId]
      : [],
  );
}

function openSeatIds(root: SplitNode): string[] {
  return collectAllTabs(root).flatMap((tab) =>
    tab.target.kind === "swarm_seat" ? [tab.target.seatId] : [],
  );
}

// Seats whose retirement this client already acted on. Each retirement clears background tabs
// once, so a retired seat opened again later for reading is left where the person put it through
// later roster polls. A restored seat is forgotten, so its next retirement clears again.
const handledRetirements = new Set<string>();

export function forgetRestoredSeats(
  handled: Set<string>,
  workspaceKey: string,
  liveSeatIds: ReadonlySet<string>,
): void {
  const prefix = `${workspaceKey}:`;
  for (const key of handled) {
    if (key.startsWith(prefix) && liveSeatIds.has(key.slice(prefix.length))) handled.delete(key);
  }
}

// An agent opened by link or notification before this client knew it opens as itself. Once its
// seat label arrives, its tab gives way to the seat's, showing that agent.
function useSeatTabsForAwaitedAgents(input: {
  serverId: string;
  workspaceId: string | null;
  workspaceKey: string;
}): void {
  const { serverId, workspaceId, workspaceKey } = input;
  const awaiting = useSeatViewed((state) => state.awaiting);
  // A narrow projection: the workspace screen must not re-render on every agent update.
  const awaitedSeats = useSessionStore((state) =>
    describeAwaitedAgents(state.sessions[serverId], serverId, awaiting),
  );
  const agentTabIds = useWorkspaceLayoutStore((state) => {
    const layout = state.layoutByWorkspace[workspaceKey];
    return layout ? openAgentIds(layout.root).join(" ") : "";
  });
  useEffect(() => {
    if (!awaitedSeats) return;
    const openAgents = new Set(agentTabIds.split(" "));
    for (const entry of awaitedSeats.split("\n")) {
      const [agentId = "", seatId = "", agentWorkspaceId = ""] = entry.split("\t");
      const key = seatAgentKey(serverId, agentId);
      if (!seatId) {
        useSeatViewed.getState().settle(key);
        continue;
      }
      // Another workspace's screen moves the agent's tab there.
      const sameWorkspace =
        normalizeWorkspaceOpaqueId(agentWorkspaceId) === normalizeWorkspaceOpaqueId(workspaceId);
      if (!sameWorkspace || !openAgents.has(agentId)) continue;
      useSeatViewed.getState().settle(key);
      redirectAgentTabToSeat({ serverId, workspaceKey, agentId, seatId });
    }
  }, [agentTabIds, awaitedSeats, serverId, workspaceId, workspaceKey]);
}

// The awaited agents this client now knows, one per line as agent, seat and workspace; empty
// while there are none, so the selector's result stays equal.
export function describeAwaitedAgents(
  session:
    | { agents: ReadonlyMap<string, Agent>; agentDetails: ReadonlyMap<string, Agent> }
    | undefined,
  serverId: string,
  awaiting: Record<string, true>,
): string {
  const prefix = `${serverId}:`;
  const lines: string[] = [];
  for (const key of Object.keys(awaiting)) {
    if (!key.startsWith(prefix)) continue;
    const agentId = key.slice(prefix.length);
    // An archived occupant's record can arrive only as a detail.
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    if (agent)
      lines.push([agentId, seatIdOfAgent(agent) ?? "", agent.workspaceId ?? ""].join("\t"));
  }
  return lines.join("\n");
}

function redirectAgentTabToSeat(input: {
  serverId: string;
  workspaceKey: string;
  agentId: string;
  seatId: string;
}): void {
  const { serverId, workspaceKey, agentId, seatId } = input;
  useSeatViewed.getState().setViewed(seatSeenKey(serverId, seatId), agentId);
  const store = useWorkspaceLayoutStore.getState();
  store.openTab({ workspaceKey, target: { kind: "swarm_seat", seatId }, intent: "reveal" });
  store.closeTabs(workspaceKey, [
    { tabId: buildDeterministicWorkspaceTabId({ kind: "agent", agentId }) },
  ]);
}

function openAgentIds(root: SplitNode): string[] {
  return collectAllTabs(root).flatMap((tab) =>
    tab.target.kind === "agent" ? [tab.target.agentId] : [],
  );
}

export function useSeatTabs(input: {
  serverId: string;
  workspaceId: string | null;
  workspaceKey: string;
  visibility: WorkspaceAgentVisibility;
}): WorkspaceAgentVisibility {
  const { serverId, workspaceKey, visibility } = input;
  useSeatTabsForAwaitedAgents(input);
  const plugin = useInstalledPlugin(serverId, "paseo-swarm");
  const liveSeatIds = useLiveSeatIds(serverId);
  // Rerun when a seat tab opens or the layout loads, not only when the roster changes.
  const seatTabIds = useWorkspaceLayoutStore((state) => {
    const layout = state.layoutByWorkspace[workspaceKey];
    return layout ? openSeatIds(layout.root).join(" ") : "";
  });
  useEffect(() => {
    if (!plugin || !liveSeatIds || !workspaceKey) return;
    forgetRestoredSeats(handledRetirements, workspaceKey, liveSeatIds);
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    if (!layout) return;
    const candidates = openSeatIds(layout.root).filter(
      (seatId) => !liveSeatIds.has(seatId) && !handledRetirements.has(`${workspaceKey}:${seatId}`),
    );
    if (candidates.length === 0) return;
    const run = { cancelled: false };
    void clearRetiredSeatTabs({ plugin, workspaceKey, candidates, run });
    return () => {
      run.cancelled = true;
    };
  }, [liveSeatIds, plugin, seatTabIds, workspaceKey]);
  return useMemo(() => withoutRetiredSeats(visibility, liveSeatIds), [liveSeatIds, visibility]);
}

async function clearRetiredSeatTabs(input: {
  plugin: InstalledPlugin;
  workspaceKey: string;
  candidates: string[];
  run: { cancelled: boolean };
}): Promise<void> {
  const { plugin, workspaceKey, run } = input;
  // The roster can lag a seat that was just created, so a seat leaves only once its own read
  // says it is retired or gone.
  const results = await Promise.all(
    input.candidates.map(async (seatId) => {
      const seat = await readSwarmSeat(plugin, seatId).catch(() => undefined);
      return seat === undefined || seat?.retired === false ? null : seatId;
    }),
  );
  if (run.cancelled) return;
  const retiredSeatIds = new Set(results.filter((seatId) => seatId !== null));
  const store = useWorkspaceLayoutStore.getState();
  const layout = store.layoutByWorkspace[workspaceKey];
  if (retiredSeatIds.size === 0 || !layout) return;
  for (const seatId of retiredSeatIds) handledRetirements.add(`${workspaceKey}:${seatId}`);
  const visibleTabIds = new Set(
    collectAllPanes(layout.root).flatMap((pane) => (pane.focusedTabId ? [pane.focusedTabId] : [])),
  );
  const tabIds = retiredSeatTabsToClear({
    tabs: collectAllTabs(layout.root),
    visibleTabIds,
    retiredSeatIds,
  });
  if (tabIds.length === 0) return;
  store.closeTabs(
    workspaceKey,
    tabIds.map((tabId) => ({ tabId, unpinAgent: false })),
  );
}
