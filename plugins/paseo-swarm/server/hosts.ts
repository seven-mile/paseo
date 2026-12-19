import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { AgentRecord } from "../shared/models";
import { store } from "./state";

// A remote seat runs its agent on a connected host (docs/connected-hosts.md) while its record,
// Tasks and mailbox stay here. Every call that names one of its agents goes to that host through
// a routed Paseo API, opened once per host and kept until the plugin stops: the shared host link
// reconnects it, and opening a route for each call would cost a handshake each time.

type HostContext = Pick<PluginHookContext, "paseo">;

interface OpenHost {
  // The local API the route was opened through. A plugin reload brings a new one.
  origin: PaseoApi;
  api: Promise<PaseoApi>;
}

const open = new Map<string, OpenHost>();

// The routed API for a connected host, opened on first use.
export function hostApi(serverId: string, context: HostContext): Promise<PaseoApi> {
  const current = open.get(serverId);
  if (current && current.origin === context.paseo) return current.api;
  if (current) void releaseHost(serverId, current);
  const api = context.paseo.hosts.client(serverId);
  const entry = { origin: context.paseo, api };
  open.set(serverId, entry);
  // A failed open is forgotten, so the next call tries again.
  api.catch(() => {
    if (open.get(serverId) === entry) open.delete(serverId);
  });
  return api;
}

async function releaseHost(serverId: string, entry: OpenHost): Promise<void> {
  if (open.get(serverId) === entry) open.delete(serverId);
  try {
    await (await entry.api).dispose();
  } catch {
    // A route that never opened or already closed has nothing to release.
  }
}

// Closes every route, when the plugin stops.
export async function releaseHosts(): Promise<void> {
  await Promise.all([...open.entries()].map(([serverId, entry]) => releaseHost(serverId, entry)));
}

// The Paseo API that runs a seat's agents: its host's, or this daemon's.
export function seatPaseo(
  seat: Pick<AgentRecord, "host">,
  context: HostContext,
): Promise<PaseoApi> | PaseoApi {
  return seat.host ? hostApi(seat.host, context) : context.paseo;
}

// The seat a Paseo agent sits in or sat in, retired seats included.
function seatRecordOf(paseoAgentId: string): AgentRecord | undefined {
  return store
    .read()
    .agents.find(
      (seat) =>
        seat.paseoAgentId === paseoAgentId ||
        seat.pastOccupants?.some((occupant) => occupant.paseoAgentId === paseoAgentId),
    );
}

// The Paseo API that runs an agent Swarm started: its seat's host's, or this daemon's for an
// agent of a local seat or one Swarm does not record. A seat keeps its host for life, so its past
// occupants ran there too.
export async function agentPaseo(paseoAgentId: string, context: HostContext): Promise<PaseoApi> {
  const seat = seatRecordOf(paseoAgentId);
  return seat ? seatPaseo(seat, context) : context.paseo;
}

// Checks, when a seat is created, that it names a host this daemon has saved and a workspace on
// that host. Only workers run remotely for now: a manager on another host would need Swarm's
// tools there, and its agent gets none of them.
export async function assertRemoteSeat(
  input: {
    host: string;
    roleClass: AgentRecord["roleClass"];
    workspaceId: string | null;
    name: string;
  },
  context: HostContext,
): Promise<void> {
  if (input.roleClass !== "worker") {
    throw new Error(
      `Only worker seats can run on another host; ${input.name} is a ${input.roleClass}`,
    );
  }
  if (!input.workspaceId) {
    throw new Error(
      `A worker on host ${input.host} needs workspaceId: a workspace on that host. Make one with create_workspace and serverId, then pass its id.`,
    );
  }
  const directory = await context.paseo.hosts.list();
  if (input.host === directory.self.serverId) {
    throw new Error(`Host ${input.host} is this daemon. Leave host out for a local seat.`);
  }
  const saved = directory.hosts.find((candidate) => candidate.serverId === input.host);
  if (!saved) {
    throw new Error(
      `Unknown host ${input.host}. list_hosts shows the hosts this daemon can reach.`,
    );
  }
  if (!saved.enabled) throw new Error(`Host ${input.host} is disabled`);
  const remote = await hostApi(input.host, context);
  const workspace = await remote.workspaces.ref(input.workspaceId).refresh();
  if (!workspace) {
    throw new Error(`Host ${input.host} has no workspace ${input.workspaceId}`);
  }
}
