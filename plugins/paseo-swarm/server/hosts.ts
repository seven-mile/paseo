import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { occupantHost, type AgentRecord } from "../shared/models";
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

// Marks an error from opening a host's route, which says the host cannot be reached now.
const ROUTE_FAILED = "paseoSwarmRouteFailed";

// The routed API for a connected host, opened on first use.
export function hostApi(serverId: string, context: HostContext): Promise<PaseoApi> {
  const current = open.get(serverId);
  if (current && current.origin === context.paseo) return current.api;
  if (current) void releaseHost(serverId, current);
  const api = context.paseo.hosts.client(serverId).catch((error: unknown) => {
    // A failed open is forgotten, so the next call tries again.
    if (open.get(serverId) === entry) open.delete(serverId);
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      [ROUTE_FAILED]: true,
    });
  });
  const entry = { origin: context.paseo, api };
  open.set(serverId, entry);
  return api;
}

let self: { origin: PaseoApi; serverId: Promise<string> } | null = null;

// This daemon's own serverId, as its connected hosts know it.
export function selfServerId(context: HostContext): Promise<string> {
  if (self?.origin === context.paseo) return self.serverId;
  const serverId = context.paseo.hosts.list().then((directory) => directory.self.serverId);
  const entry = { origin: context.paseo, serverId };
  self = entry;
  serverId.catch(() => {
    if (self === entry) self = null;
  });
  return serverId;
}

// True when a call failed because the host or the link to it is down, rather than because the
// host refused it: the route did not open, the connection dropped, or the request timed out. The
// same send can go again once the host is back, and its messageId keeps it from landing twice.
export function hostUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { [ROUTE_FAILED]?: boolean })[ROUTE_FAILED]) return true;
  const code = (error as { code?: unknown }).code;
  return (
    error.name === "DaemonConnectionError" ||
    code === "DAEMON_CONNECTION_LOST" ||
    code === "DAEMON_REQUEST_TIMEOUT"
  );
}

// Drops a host's route after a call found it down, so the next call opens a new one rather than
// reusing a route that may never recover.
export function forgetHostRoute(serverId: string, error: unknown): void {
  const entry = open.get(serverId);
  if (entry && hostUnreachable(error)) void releaseHost(serverId, entry);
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

// The Paseo API that runs an agent Swarm started: the host its occupancy recorded, or this
// daemon's for an agent Swarm does not record. Each occupant keeps where it ran, so an earlier
// occupant's history is still found if its seat's host is not where it ran.
export async function agentPaseo(paseoAgentId: string, context: HostContext): Promise<PaseoApi> {
  const seat = seatRecordOf(paseoAgentId);
  if (!seat) return context.paseo;
  const occupant =
    seat.paseoAgentId === paseoAgentId
      ? seat.occupant
      : seat.pastOccupants?.find((past) => past.paseoAgentId === paseoAgentId);
  const host = occupantHost(seat, occupant);
  return host ? hostApi(host, context) : context.paseo;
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
