import { useEffect, useMemo } from "react";
import { z } from "zod";
import { useFetchQuery } from "@/data/query";
import { useInstalledPlugin } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { deliveredArtifactSchema } from "./artifact-model";
import { seatConversationAgentId, shownSeatOccupant, type ShownSeatOccupant } from "./seat-model";
import { seatSeenKey, useSeatViewed } from "./seat-seen-store";
import {
  SWARM_POLL_MS,
  parseSwarmRead,
  selectSwarmValue,
  swarmConditionalQuery,
  type SwarmRevisioned,
} from "./sync";

const configSchema = z.object({
  provider: z.string().optional(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
});

const occupantSchema = z.object({
  number: z.number(),
  config: configSchema.optional(),
  boundAt: z.string().optional(),
});

const handoverOccupantSchema = z.object({
  number: z.number(),
  paseoAgentId: z.string(),
  config: configSchema.optional(),
});

// A seat as the roster lists it. The plugin's seat summary is the source.
export const rosterSeatSchema = z.object({
  id: z.string(),
  swarmId: z.string().optional(),
  // Null until the seat's first message starts its agent.
  paseoAgentId: z.string().nullable(),
  name: z.string(),
  qualifiedName: z.string().optional(),
  roleClass: z.enum(["planner", "supervisor", "worker"]),
  role: z.string().optional(),
  reportsTo: z.string().nullable(),
  workspaceId: z.string().nullable(),
  retired: z.boolean(),
  // Why the seat's agent will be replaced when mail next wakes it.
  pending: z.object({ kind: z.string(), reason: z.string() }).nullable().optional(),
});
export type RosterSeat = z.infer<typeof rosterSeatSchema>;

// One seat with its occupants, as its seat tab reads it.
export const swarmSeatSchema = rosterSeatSchema.extend({
  agentConfig: configSchema.optional(),
  occupant: occupantSchema.optional(),
  pastOccupants: z
    .array(
      occupantSchema.extend({
        paseoAgentId: z.string(),
        retiredAt: z.string(),
        reason: z.string(),
      }),
    )
    .optional(),
  // Every handover, oldest first. Daemons from before the log leave it out.
  handovers: z
    .array(
      z.object({
        at: z.string(),
        from: handoverOccupantSchema,
        to: handoverOccupantSchema,
        reason: z.string(),
        returning: z.boolean(),
      }),
    )
    .optional(),
  // The agent the seat is bringing in before it binds it.
  arrivingAgentId: z.string().nullable().optional(),
});
export type SwarmSeat = z.infer<typeof swarmSeatSchema>;

export const rosterSchema = z.object({
  agents: z.array(rosterSeatSchema),
  swarms: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      projectId: z.string().nullable(),
      // The workspace that shows the swarm's artifact copies; absent before the first publish.
      artifactsWorkspaceId: z.string().optional(),
    }),
  ),
  // Swarm features the host supports; absent on older hosts.
  features: z.array(z.string()).optional(),
});
export type Roster = z.infer<typeof rosterSchema>;

export function swarmRosterKey(serverId: string) {
  return ["swarm", "roster", serverId];
}

export function swarmSeatKey(serverId: string, seatId: string) {
  return ["swarm", "seat", serverId, seatId];
}

function requirePlugin(plugin: InstalledPlugin | null): InstalledPlugin {
  if (!plugin) throw new Error("Paseo Swarm plugin is not installed on this host");
  return plugin;
}

// The seats that are not retired, in every swarm on the host.
export function useSwarmRoster(plugin: InstalledPlugin) {
  return useRosterQuery(plugin);
}

function useRosterQuery(plugin: InstalledPlugin | null) {
  const serverId = plugin?.serverId ?? "";
  const rosterKey = useMemo(() => swarmRosterKey(serverId), [serverId]);
  return useFetchQuery(
    {
      queryKey: rosterKey,
      queryFn: swarmConditionalQuery({
        queryClient: plugin?.queryClient,
        queryKey: rosterKey,
        schema: rosterSchema,
        read: (etag) => requirePlugin(plugin).invoke("swarm.roster.read", etag ? { etag } : {}),
      }),
      select: selectSwarmValue<Roster>,
      enabled: plugin !== null,
      refetchInterval: SWARM_POLL_MS,
      dataShape: "value",
      staleTimeMs: SWARM_POLL_MS - 500,
    },
    plugin?.queryClient,
  );
}

// Whether the workspace shows a swarm's artifact copies. Swarm replaces a copy from its author's
// source, so the file pane offers no editing there: an edit would be lost at the next copy.
export function useIsSwarmArtifactsWorkspace(serverId: string, workspaceId: string): boolean {
  const plugin = useInstalledPlugin(serverId, "paseo-swarm");
  const roster = useRosterQuery(plugin).data;
  return roster?.swarms.some((swarm) => swarm.artifactsWorkspaceId === workspaceId) ?? false;
}

// A delivery the seat addressed to the person, so its conversation shows the result without the
// seat repeating it.
const seatDeliverySchema = z.object({
  activityId: z.string(),
  swarmId: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  as: z.enum(["to", "cc"]),
  taskState: z.string().optional(),
  body: z.string(),
  // The artifacts it carried; absent when none, and on hosts from before artifacts.
  artifacts: z.array(deliveredArtifactSchema).optional(),
  createdAt: z.string(),
});
export type SeatDelivery = z.infer<typeof seatDeliverySchema>;

const seatReadSchema = z.object({
  seat: swarmSeatSchema.nullable(),
  // Absent on hosts from before addressing.
  deliveries: z.array(seatDeliverySchema).optional(),
});
type SeatRead = z.infer<typeof seatReadSchema>;
const NO_DELIVERIES: SeatDelivery[] = [];

// The roster and one seat read once, for a send made outside the seat's own view.
export async function readSwarmRoster(plugin: InstalledPlugin): Promise<Roster> {
  return parseSwarmRead(rosterSchema, await plugin.invoke("swarm.roster.read", {}));
}

export async function readSwarmSeat(
  plugin: InstalledPlugin,
  seatId: string,
): Promise<SwarmSeat | null> {
  return parseSwarmRead(seatReadSchema, await plugin.invoke("swarm.seat.read", { seatId })).seat;
}

// One seat and its occupants, retired seats included. A poll whose etag still holds costs a few
// hundred bytes, so a seat tab can follow its occupant without reading the roster.
export function useSwarmSeat(plugin: InstalledPlugin | null, seatId: string) {
  const serverId = plugin?.serverId ?? "";
  const seatKey = useMemo(() => swarmSeatKey(serverId, seatId), [seatId, serverId]);
  const query = useFetchQuery(
    {
      queryKey: seatKey,
      queryFn: swarmConditionalQuery({
        queryClient: plugin?.queryClient,
        queryKey: seatKey,
        schema: seatReadSchema,
        read: (etag) =>
          requirePlugin(plugin).invoke("swarm.seat.read", { seatId, ...(etag ? { etag } : {}) }),
      }),
      select: selectSwarmValue<SeatRead>,
      enabled: plugin !== null && seatId.length > 0,
      refetchInterval: SWARM_POLL_MS,
      dataShape: "value",
      staleTimeMs: SWARM_POLL_MS - 500,
    },
    plugin?.queryClient,
  );
  return {
    seat: query.data?.seat ?? null,
    deliveries: query.data?.deliveries ?? NO_DELIVERIES,
    isPending: query.isPending,
    error: query.error,
  };
}

// The agent a seat tab shows, for the agent actions a tab of its kind offers (reload, copy the
// resume command): the occupant on screen, with whether it is live. Null for any other tab, and
// for a seat with no agent yet.
export function useSeatTabAgent(
  serverId: string | null,
  tab: { target: WorkspaceTabTarget } | null | undefined,
): { agentId: string; live: boolean } | null {
  const seatId = tab?.target.kind === "swarm_seat" ? tab.target.seatId : "";
  const plugin = useInstalledPlugin(serverId ?? "", "paseo-swarm");
  const { seat } = useSwarmSeat(seatId ? plugin : null, seatId);
  const shown = useShownSeatOccupant(serverId ?? "", seat);
  const agentId = shown?.agentId ?? null;
  const live = shown?.live ?? false;
  return useMemo(() => (agentId ? { agentId, live } : null), [agentId, live]);
}

// The occupant a seat's view shows, by the person's choice or the link they followed. A choice
// of the current occupant clears, so the view keeps following the seat through a handover.
export function useShownSeatOccupant(
  serverId: string,
  seat: SwarmSeat | null,
): ShownSeatOccupant | null {
  const seatKey = seatSeenKey(serverId, seat?.id ?? "");
  const viewedAgentId = useSeatViewed((state) => state.viewed[seatKey] ?? null);
  const currentAgentId = seat ? seatConversationAgentId(seat) : null;
  useEffect(() => {
    if (viewedAgentId && viewedAgentId === currentAgentId) {
      useSeatViewed.getState().setViewed(seatKey, null);
    }
  }, [currentAgentId, seatKey, viewedAgentId]);
  return seat ? shownSeatOccupant(seat, viewedAgentId) : null;
}

// Whether a seat tab's agent takes a reload: "history" for an occupant no send reaches.
export function seatTabAgentState(agent: { live: boolean } | null): "live" | "history" | null {
  if (!agent) return null;
  return agent.live ? "live" : "history";
}

// Whether this client last read the seat as retired; false before it has read the seat. An open
// seat tab keeps its read fresh.
export function seatReadAsRetired(plugin: InstalledPlugin, seatId: string): boolean {
  const held = plugin.queryClient?.getQueryData<SwarmRevisioned<SeatRead>>(
    swarmSeatKey(plugin.serverId, seatId),
  );
  return held?.value.seat?.retired === true;
}

// The seats on the host that are not retired, or null until the roster loads or without Swarm.
export function useLiveSeatIds(serverId: string): ReadonlySet<string> | null {
  const plugin = useInstalledPlugin(serverId, "paseo-swarm");
  const roster = useRosterQuery(plugin).data;
  return useMemo(() => (roster ? new Set(roster.agents.map((seat) => seat.id)) : null), [roster]);
}
