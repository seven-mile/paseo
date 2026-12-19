import { randomUUID } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type {
  AgentConfig,
  AgentRecord,
  Handover,
  MailboxMessage,
  Occupant,
  PastOccupant,
} from "../shared/models";
import {
  agentQualifiedName,
  currentOccupant,
  handoverLog,
  handoverSide,
  mailboxMessageStatus,
  occupantHost,
  providerFamily,
} from "../shared/models";
import {
  initialPrompt,
  promptRevision,
  refreshedPrompt,
  returnBrief,
  standingPrompt,
  takeoverBrief,
} from "./prompts";
import { agentPaseo, seatPaseo, selfServerId } from "./hosts";
import { readPwa, type PwaFiles } from "./pwa";
import {
  adjustedConfig,
  bootConfig,
  planSeat,
  settingsLostOnProviderChange,
  type SeatPlan,
} from "./seat-policy";
import { mutateSpec } from "./spec";
import { store } from "./state";
import { swarmOf } from "./swarms";

type SeatContext = Pick<PluginHookContext, "paseo">;

const PARENT_LABEL = "paseo.parent-agent-id";
// Marks every agent Swarm starts for a seat, with the seat's swarm and qualified name. The daemon
// reads it to keep native agent tools from a seat's agent when it cannot reach Swarm to look the
// seat up.
const SEAT_LABEL = "paseo-swarm.seat";
// The seat id, which outlives renames. Clients open an agent with it as the seat's tab, so the
// person talks to the seat rather than to one of its occupants.
const SEAT_ID_LABEL = "paseo-swarm.seat-id";
// Swarm owns its agents' lifecycle, so closing one's tab only changes the layout: the agent and
// its runtime outlive the tab, and Stop and Archive stay explicit. The label stays when the agent
// leaves its seat, since Swarm still manages its history. Paseo's TAB_CLOSE_LABEL contract.
const TAB_CLOSE_LABEL = "paseo.tab-close";
// On an agent that runs on a connected host, the serverId of this daemon, which keeps its seat.
// Clients that open the agent's workspace on that host read the seat from here.
const ROSTER_SERVER_LABEL = "paseo-swarm.roster-server-id";

async function seatLabels(
  seat: AgentRecord,
  context: SeatContext,
): Promise<Record<string, string>> {
  return {
    [SEAT_LABEL]: `${swarmOf(seat).id}/${agentQualifiedName(seat)}`,
    [SEAT_ID_LABEL]: seat.id,
    [TAB_CLOSE_LABEL]: "layout-only",
    ...(seat.host ? { [ROSTER_SERVER_LABEL]: await selfServerId(context) } : {}),
  };
}

// Gives the labels Swarm declared later, TAB_CLOSE_LABEL and SEAT_ID_LABEL, to the agents it
// started before: every current and past occupant it records, retired seats included. One listing
// finds the ones missing either; the update leaves an archived agent archived. Agents Swarm does
// not record are left alone.
export async function declareSeatLabels(context: SeatContext): Promise<number> {
  const seatByAgent = new Map<string, string>();
  for (const seat of store.read().agents) {
    if (seat.paseoAgentId) seatByAgent.set(seat.paseoAgentId, seat.id);
    for (const past of seat.pastOccupants ?? []) seatByAgent.set(past.paseoAgentId, seat.id);
  }
  if (seatByAgent.size === 0) return 0;
  const undeclared: Array<{ agentId: string; seatId: string }> = [];
  let cursor: string | undefined;
  do {
    const page = await context.paseo.agents.list({
      filter: { includeArchived: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of page.entries) {
      const seatId = seatByAgent.get(agent.id);
      if (!seatId) continue;
      if (
        agent.labels?.[TAB_CLOSE_LABEL] !== "layout-only" ||
        agent.labels?.[SEAT_ID_LABEL] !== seatId
      ) {
        undeclared.push({ agentId: agent.id, seatId });
      }
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  for (const { agentId, seatId } of undeclared) {
    await context.paseo.agents
      .ref(agentId)
      .update({ labels: { [TAB_CLOSE_LABEL]: "layout-only", [SEAT_ID_LABEL]: seatId } });
  }
  return undeclared.length;
}

const now = () => new Date().toISOString();

function assertRoleClass(
  pwaRoleClass: AgentRecord["roleClass"],
  agentRoleClass: AgentRecord["roleClass"],
  role: string,
): void {
  if (pwaRoleClass !== agentRoleClass) {
    throw new Error(`Role ${role} belongs to role class ${pwaRoleClass}, not ${agentRoleClass}`);
  }
}

// Creation, refresh and replacement all assemble from the swarm's accepted PWA, so each gives an
// agent what a new agent with the same identity would get, and none reads a file not yet accepted.
export function assemblePrompt(
  agent: Pick<AgentRecord, "name" | "qualifiedName" | "roleClass" | "role" | "reportsTo" | "host">,
  files: PwaFiles,
) {
  const pwa = readPwa(files, agent.role);
  assertRoleClass(pwa.roleClass, agent.roleClass, agent.role);
  return {
    pwa,
    received: {
      revision: promptRevision({ pwa, agent }),
      pwaRevision: pwa.revision,
      receivedAt: now(),
    },
  };
}

// Paseo agents a seat is bringing in, by id, until the seat binds them: a new agent while it is
// created, or an earlier occupant while its session resumes. The daemon picks an agent's tools as
// its session opens, so the agent must already count as the seat's then.
const arriving = new Map<string, string>();

async function bringIn<T>(paseoAgentId: string, seatId: string, run: () => Promise<T>): Promise<T> {
  arriving.set(paseoAgentId, seatId);
  try {
    return await run();
  } finally {
    arriving.delete(paseoAgentId);
  }
}

// The active seat a Paseo agent occupies or is arriving in.
export function seatOfAgent(paseoAgentId: string): AgentRecord | undefined {
  const seats = store.read().agents.filter((seat) => !seat.retired);
  const arrivingIn = arriving.get(paseoAgentId);
  return (
    seats.find((seat) => seat.paseoAgentId === paseoAgentId) ??
    (arrivingIn ? seats.find((seat) => seat.id === arrivingIn) : undefined)
  );
}

// The seat a Paseo agent occupied before its seat retired or replaced it.
function formerSeatOf(paseoAgentId: string): AgentRecord | undefined {
  return store
    .read()
    .agents.find(
      (seat) =>
        seat.paseoAgentId === paseoAgentId ||
        seat.pastOccupants?.some((occupant) => occupant.paseoAgentId === paseoAgentId),
    );
}

// A seat named by its roster id, or by its qualified name within a swarm. With no swarm named, a
// qualified name must belong to one seat across every swarm.
export function findSeat(
  swarmId: string | undefined,
  reference: string,
  includeRetired = false,
): AgentRecord {
  const agents = store
    .read()
    .agents.filter(
      (agent) => (includeRetired || !agent.retired) && (!swarmId || agent.swarmId === swarmId),
    );
  const byId = agents.find((agent) => agent.id === reference);
  if (byId) return byId;
  const named = agents.filter((agent) => agentQualifiedName(agent) === reference);
  if (named.length > 1)
    throw new Error(`Seat ${reference} exists in several swarms. Name the swarm.`);
  if (named.length === 0) throw new Error(`Unknown Swarm seat: ${reference}`);
  return named[0];
}

function definedConfig(config: AgentConfig): AgentConfig {
  return Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined),
  ) as AgentConfig;
}

// What the live Paseo agent runs, for records stamped before seats existed.
export async function observedConfig(
  paseoAgentId: string,
  context: SeatContext,
): Promise<AgentConfig> {
  const paseo = await agentPaseo(paseoAgentId, context);
  const snapshot = (await paseo.agents.ref(paseoAgentId).refresh())?.agent;
  if (!snapshot) return {};
  return definedConfig({
    provider: snapshot.model ? `${snapshot.provider}/${snapshot.model}` : snapshot.provider,
    modeId: snapshot.currentModeId ?? undefined,
    thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
  });
}

// True while the seat's Paseo agent runs a turn. A stale occupant finishes that turn first.
// An agent Paseo no longer has runs no turn; a failed lookup throws, so the caller holds the seat
// rather than replacing an agent that may be mid-turn.
export async function occupantRunning(seat: AgentRecord, context: SeatContext): Promise<boolean> {
  if (seat.paseoAgentId === null) return false;
  const paseo = await seatPaseo(seat, context);
  const snapshot = (await paseo.agents.ref(seat.paseoAgentId).refresh())?.agent;
  return snapshot?.status === "running";
}

// Rows the old occupant was handed but never finished a turn on go back to the queue.
function requeueUnconsumed(paseoAgentId: string): MailboxMessage[] {
  return store
    .read()
    .messages.filter(
      (message) =>
        message.deliveredToPaseoAgentId === paseoAgentId &&
        mailboxMessageStatus(message) === "delivered",
    )
    .map((message) =>
      Object.assign({}, message, { deliveredAt: null, deliveredToPaseoAgentId: null }),
    );
}

async function retireOldAgent(paseoAgentId: string, context: SeatContext): Promise<void> {
  try {
    const paseo = await agentPaseo(paseoAgentId, context);
    // Archiving cascades to Paseo children, which would take a supervisor's workers with it.
    const children: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({
        filter: { includeArchived: false },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of page.entries) {
        if (entry.agent.labels?.[PARENT_LABEL] === paseoAgentId) children.push(entry.agent.id);
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    for (const child of children) await paseo.agents.ref(child).detach();
    await paseo.agents.ref(paseoAgentId).archive();
  } catch (error) {
    // The seat no longer points at it, so nothing will wake it; leave it for manual cleanup.
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[paseo-swarm] Could not archive replaced agent ${paseoAgentId}: ${detail}`);
  }
}

// The Paseo agent in a seat that has one; reserved seats have none until their first mail.
export function occupantId(seat: AgentRecord): string {
  if (seat.paseoAgentId === null) {
    throw new Error(`Seat ${agentQualifiedName(seat)} has no agent yet`);
  }
  return seat.paseoAgentId;
}

function nextOccupantNumber(seat: AgentRecord): number {
  const numbers = (seat.pastOccupants ?? []).map((past) => past.number);
  return Math.max(currentOccupant(seat).number, ...numbers) + 1;
}

// Moves the seat to another Paseo agent: the current one becomes a past occupant, rows it never
// finished go back to the queue, and it is archived once nothing points at it.
async function rebind(
  stale: AgentRecord,
  next: { paseoAgentId: string; occupant: Occupant; prompt: AgentRecord["prompt"] | null },
  reason: string,
  context: SeatContext,
): Promise<AgentRecord> {
  let result!: AgentRecord;
  await store.commit((state) => {
    const seat = state.agents.find((agent) => agent.id === stale.id);
    if (!seat) throw new Error(`Swarm seat disappeared during replacement: ${stale.id}`);
    const retired: PastOccupant = {
      ...currentOccupant(seat),
      paseoAgentId: occupantId(seat),
      retiredAt: next.occupant.boundAt,
      reason,
      ...(seat.prompt ? { prompt: seat.prompt } : {}),
    };
    const pastOccupants = seat.pastOccupants ?? [];
    const handover: Handover = {
      at: next.occupant.boundAt,
      from: handoverSide(retired),
      to: handoverSide({ ...next.occupant, paseoAgentId: next.paseoAgentId }),
      reason,
      returning: pastOccupants.some((past) => past.paseoAgentId === next.paseoAgentId),
    };
    result = {
      ...seat,
      paseoAgentId: next.paseoAgentId,
      occupant: next.occupant,
      pastOccupants: [
        ...pastOccupants.filter((past) => past.paseoAgentId !== next.paseoAgentId),
        retired,
      ],
      handovers: [...handoverLog(seat), handover],
      prompt: next.prompt ?? undefined,
      updatedAt: next.occupant.boundAt,
    };
    return [
      { op: "put", collection: "agents", record: result },
      ...requeueUnconsumed(occupantId(seat)).map((record) => ({
        op: "put" as const,
        collection: "messages" as const,
        record,
      })),
    ];
  });
  await retireOldAgent(occupantId(stale), context);
  return result;
}

// Boots a fresh Paseo agent for the seat and rebinds the seat to it. The new agent runs in the
// seat's workspace with the standing prompt from the swarm's accepted PWA; the mail that woke the seat is
// delivered to it afterwards.
async function replaceOccupant(
  stale: AgentRecord,
  reason: string,
  context: SeatContext,
): Promise<AgentRecord> {
  const config = bootConfig(stale.agentConfig ?? {}, currentOccupant(stale).config);
  if (!config.provider) {
    throw new Error(`Seat ${agentQualifiedName(stale)} has no provider to start a new agent with`);
  }
  const assembled = assemblePrompt(stale, swarmOf(stale).source.files);
  const number = nextOccupantNumber(stale);
  const systemPrompt = initialPrompt({
    pwa: assembled.pwa,
    agent: stale,
    brief: takeoverBrief({
      seat: agentQualifiedName(stale),
      occupant: number,
      previous: currentOccupant(stale).number,
      reason,
      manager: stale.reportsTo,
    }),
  });
  const paseoAgentId = randomUUID();
  const create = {
    agentId: paseoAgentId,
    config: { ...config, provider: config.provider!, systemPrompt },
    title: stale.name,
    labels: await seatLabels(stale, context),
  };
  return bringIn(paseoAgentId, stale.id, async () => {
    if (stale.workspaceId) {
      const paseo = await seatPaseo(stale, context);
      await paseo.workspaces.ref(stale.workspaceId).agents.create(create);
    } else {
      const cwd = (await context.paseo.agents.ref(occupantId(stale)).refresh())?.agent.cwd;
      if (!cwd) throw new Error(`Seat ${agentQualifiedName(stale)} has no workspace to start in`);
      await context.paseo.agents.create({ ...create, cwd });
    }
    const occupant = {
      number,
      config,
      generation: stale.generation ?? 0,
      boundAt: now(),
      host: stale.host ?? null,
    };
    return rebind(stale, { paseoAgentId, occupant, prompt: assembled.received }, reason, context);
  });
}

// Where a seat works, chosen when its first agent starts and kept from then on. A planner works
// at its project's root. A supervisor gets a worktree of its own, so supervisors never edit the
// same checkout; a worker shares its manager's workspace, placing the manager first if needed.
async function placeSeat(seat: AgentRecord, context: SeatContext): Promise<string> {
  if (seat.workspaceId) return seat.workspaceId;
  const pending = placing.get(seat.id);
  if (pending) return pending;
  const placed = placeNewSeat(seat, context).finally(() => placing.delete(seat.id));
  placing.set(seat.id, placed);
  return placed;
}

// Seats being placed, by id, so two deliveries never make two workspaces for one seat.
const placing = new Map<string, Promise<string>>();

async function placeNewSeat(seat: AgentRecord, context: SeatContext): Promise<string> {
  const name = agentQualifiedName(seat);
  // A remote seat is created with its workspace on its host; Swarm makes none there.
  if (seat.host) throw new Error(seatNeedsPlacement(seat)!);
  let workspaceId: string;
  if (seat.roleClass === "worker") {
    if (!seat.reportsTo)
      throw new Error(`Worker seat ${name} has no manager to share a workspace with`);
    workspaceId = await placeSeat(findSeat(seat.swarmId, seat.reportsTo), context);
  } else {
    const projectId = swarmOf(seat).projectId ?? seat.projectId;
    const project = projectId
      ? (await context.paseo.projects.list({})).projects.find(
          (candidate) => candidate.projectId === projectId,
        )
      : undefined;
    if (!project) throw new Error(`Seat ${name} has no workspace and no project to make one in`);
    workspaceId =
      seat.roleClass === "planner"
        ? (
            await context.paseo.workspaces.create({
              source: {
                kind: "directory",
                path: project.projectRootPath,
                projectId: project.projectId,
              },
              title: seat.name,
            })
          ).id
        : await supervisorWorktree(seat, project.projectId, context);
  }
  await store.commit((state) => {
    const current = state.agents.find((agent) => agent.id === seat.id);
    if (!current) throw new Error(`Swarm seat disappeared while placing it: ${seat.id}`);
    return [{ op: "put", collection: "agents", record: { ...current, workspaceId } }];
  });
  return workspaceId;
}

// A supervisor never falls back to the project's own checkout: without a worktree it does not start.
async function supervisorWorktree(
  seat: AgentRecord,
  projectId: string,
  context: SeatContext,
): Promise<string> {
  const name = agentQualifiedName(seat);
  try {
    const workspace = await context.paseo.workspaces.create({
      source: {
        kind: "worktree",
        projectId,
        action: "branch-off",
        worktreeSlug: name.replace(/[^a-z0-9]+/gi, "-").toLowerCase(),
      },
      title: seat.name,
    });
    return workspace.id;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Seat ${name} needs a worktree of its own, and Paseo could not create one: ${detail}`,
      {
        cause: error,
      },
    );
  }
}

// Starts the first agent of a reserved seat, in the seat's workspace with the standing prompt from
// the swarm's accepted PWA. The mail that woke the seat is its first instruction.
async function startOccupant(seat: AgentRecord, context: SeatContext): Promise<void> {
  const config = bootConfig(seat.agentConfig ?? {}, {});
  if (!config.provider) {
    throw new Error(`Seat ${agentQualifiedName(seat)} has no provider to start an agent with`);
  }
  const workspaceId = await placeSeat(seat, context);
  const assembled = assemblePrompt(seat, swarmOf(seat).source.files);
  const paseoAgentId = randomUUID();
  await bringIn(paseoAgentId, seat.id, async () => {
    const paseo = await seatPaseo(seat, context);
    await paseo.workspaces.ref(workspaceId).agents.create({
      agentId: paseoAgentId,
      config: {
        ...config,
        provider: config.provider!,
        systemPrompt: standingPrompt({ pwa: assembled.pwa, agent: seat }),
      },
      title: seat.name,
      labels: await seatLabels(seat, context),
    });
    const boundAt = now();
    await store.commit((state) => {
      const current = state.agents.find((agent) => agent.id === seat.id);
      if (!current) throw new Error(`Swarm seat disappeared while starting: ${seat.id}`);
      return [
        {
          op: "put",
          collection: "agents",
          record: {
            ...current,
            paseoAgentId,
            occupant: {
              number: 1,
              config,
              generation: current.generation ?? 0,
              boundAt,
              host: current.host ?? null,
            },
            prompt: assembled.received,
            updatedAt: boundAt,
          },
        },
      ];
    });
  });
}

// Brings back an earlier occupant that runs the seat's spec as it stands, so its session resumes
// with its context. The return brief is the probe: if Paseo cannot resume that session the send
// fails, and the caller starts a new agent instead. A session that resumes but fails later, during
// the return turn, is not caught here; a reset gives the seat a new agent.
async function reviveOccupant(
  stale: AgentRecord,
  past: PastOccupant,
  reason: string,
  context: SeatContext,
): Promise<AgentRecord> {
  const { paseoAgentId, retiredAt: _retired, reason: _reason, prompt, ...stamp } = past;
  return bringIn(paseoAgentId, stale.id, async () => {
    const boundAt = now();
    const paseo = await seatPaseo({ host: occupantHost(stale, past) ?? undefined }, context);
    await paseo.agents.ref(paseoAgentId).send(
      returnBrief({
        seat: agentQualifiedName(stale),
        occupant: past.number,
        covering: currentOccupant(stale).number,
        reason,
      }),
      { messageId: `seat-return-${stale.id}-${boundAt}` },
    );
    // An agent retired before its prompt was recorded counts as stale and gets the current one.
    return rebind(
      stale,
      {
        paseoAgentId,
        occupant: { ...stamp, boundAt, host: occupantHost(stale, past) },
        prompt: prompt ?? null,
      },
      reason,
      context,
    );
  });
}

async function adjustOccupant(
  seat: AgentRecord,
  plan: Extract<SeatPlan, { kind: "adjust" }>,
  context: SeatContext,
): Promise<void> {
  const paseo = await seatPaseo(seat, context);
  await paseo.agents.ref(occupantId(seat)).applyConfig(plan.apply);
  await store.commit((state) => {
    const current = state.agents.find((agent) => agent.id === seat.id);
    if (!current || current.paseoAgentId !== seat.paseoAgentId) return [];
    const occupant = currentOccupant(current);
    const config = adjustedConfig(definedConfig(current.agentConfig ?? {}), occupant.config);
    return [
      {
        op: "put",
        collection: "agents",
        record: { ...current, occupant: { ...occupant, config }, updatedAt: now() },
      },
    ];
  });
}

// An agent whose standing prompt is older than the one assembled from the swarm's accepted PWA
// gets the current one ahead of its next mail, so an accepted change or a plugin upgrade reaches
// running agents without a reset. The seat's receipt moves only once Paseo accepts the send. A
// prompt that cannot be assembled, or a send that fails, throws: mail that depends on the prompt
// must not go out ahead of it.
export async function refreshStalePrompt(seat: AgentRecord, context: SeatContext): Promise<void> {
  if (seat.paseoAgentId === null) return;
  const assembled = assemblePrompt(seat, swarmOf(seat).source.files);
  if (seat.prompt?.revision === assembled.received.revision) return;
  // The same messageId for the same revision, so a retry after a lost reply is not sent twice.
  const paseo = await seatPaseo(seat, context);
  await paseo.agents
    .ref(seat.paseoAgentId)
    .send(refreshedPrompt({ pwa: assembled.pwa, agent: seat, changed: true }), {
      messageId: `prompt-refresh-${seat.paseoAgentId}-${assembled.received.revision}`,
      activeTurnBehavior: "steer",
    });
  await store.commit((state) => {
    const current = state.agents.find((agent) => agent.id === seat.id);
    if (!current || current.paseoAgentId !== seat.paseoAgentId) return [];
    return [
      {
        op: "put",
        collection: "agents",
        record: { ...current, prompt: assembled.received, updatedAt: now() },
      },
    ];
  });
}

// Brings the seat's agent in line with the seat, as planSeat decides. The caller makes sure the
// current agent is not mid-turn.
export async function reconcileSeat(seat: AgentRecord, context: SeatContext): Promise<void> {
  const plan = planSeat(seat);
  switch (plan.kind) {
    case "keep":
      return;
    case "start":
      await startOccupant(seat, context);
      return;
    case "adjust":
      await adjustOccupant(seat, plan, context);
      return;
    case "revive":
      try {
        await reviveOccupant(seat, plan.occupant, plan.reason, context);
        return;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(
          `[paseo-swarm] Could not bring back occupant ${plan.occupant.number} of seat ${agentQualifiedName(seat)}: ${detail}`,
        );
      }
      await replaceOccupant(seat, plan.reason, context);
      return;
    case "replace":
      await replaceOccupant(seat, plan.reason, context);
      return;
  }
}

// What a seat's next mail does first: the plan for its agent, and whether that agent still has to
// receive the standing prompt assembled from the swarm's accepted PWA. A first or a new agent boots
// with that prompt, so only a kept, adjusted or revived one can be behind.
// arrivingAgentId is the agent a seat is bringing in before it binds it: a new agent while Paseo
// creates it, or an earlier occupant while its session resumes. It is already running then, so a
// view of the seat can show it before the seat names it.
export type SeatView = AgentRecord & {
  pending: { kind: Exclude<SeatPlan["kind"], "keep"> | "refresh"; reason: string } | null;
  arrivingAgentId: string | null;
};

function arrivingAgentOf(seatId: string): string | null {
  for (const [paseoAgentId, arrivingIn] of arriving) {
    if (arrivingIn === seatId) return paseoAgentId;
  }
  return null;
}

function promptBehind(seat: AgentRecord, plan: SeatPlan): string | null {
  if (seat.paseoAgentId === null || plan.kind === "start" || plan.kind === "replace") return null;
  const receipt = plan.kind === "revive" ? plan.occupant.prompt : seat.prompt;
  try {
    const expected = assemblePrompt(seat, swarmOf(seat).source.files).received.revision;
    return receipt?.revision === expected ? null : "standing prompt changed";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `standing prompt cannot be assembled: ${detail}`;
  }
}

// Why a seat on another host cannot start: it has no workspace there yet, as on a deployment that
// rebuilt it from swarm.yaml. Null when it can.
export function seatNeedsPlacement(seat: AgentRecord): string | null {
  if (!seat.host || seat.workspaceId) return null;
  return `Seat ${agentQualifiedName(seat)} needs a workspace on host ${seat.host}. Its manager makes one with create_workspace and that serverId, then calls swarm_seat_create again with this seat's name, role, host and workspaceId to place it. Its mail waits until then.`;
}

export function seatView(seat: AgentRecord): SeatView {
  const placement = seatNeedsPlacement(seat);
  if (placement) {
    return {
      ...seat,
      handovers: handoverLog(seat),
      pending: { kind: "start", reason: placement },
      arrivingAgentId: null,
    };
  }
  const plan = planSeat(seat);
  const prompt = promptBehind(seat, plan);
  const arrivingAgentId = arrivingAgentOf(seat.id);
  if (plan.kind === "keep") {
    return {
      ...seat,
      handovers: handoverLog(seat),
      pending: prompt ? { kind: "refresh", reason: prompt } : null,
      arrivingAgentId,
    };
  }
  const reason = prompt ? `${plan.reason}; then ${prompt}` : plan.reason;
  return {
    ...seat,
    handovers: handoverLog(seat),
    pending: { kind: plan.kind, reason },
    arrivingAgentId,
  };
}

export function listSeats(input: {
  swarmId?: string;
  projectId?: string;
  includeRetired: boolean;
  paseoAgentId?: string;
}): SeatView[] {
  if (input.paseoAgentId) {
    const seat =
      seatOfAgent(input.paseoAgentId) ??
      (input.includeRetired ? formerSeatOf(input.paseoAgentId) : undefined);
    return seat ? [seatView(seat)] : [];
  }
  return store
    .read()
    .agents.filter(
      (seat) =>
        (input.includeRetired || !seat.retired) &&
        (!input.swarmId || seat.swarmId === input.swarmId) &&
        (!input.projectId || seat.projectId === input.projectId),
    )
    .map(seatView);
}

function resolveSeats(swarmId: string | undefined, references: string[]): AgentRecord[] {
  const seats = new Map<string, AgentRecord>();
  for (const reference of references) {
    const seat = findSeat(swarmId, reference);
    seats.set(seat.id, seat);
  }
  return [...seats.values()];
}

// Seats made before seats existed carry no stamp and no spec. What the live agent runs stands in
// for both, once, so a seat edit compares against what actually runs and a new agent keeps it.
async function withOccupantStamp(seat: AgentRecord, context: SeatContext): Promise<AgentRecord> {
  if (seat.occupant || seat.paseoAgentId === null) return seat;
  let config: AgentConfig = {};
  try {
    config = await observedConfig(seat.paseoAgentId, context);
  } catch {
    // Left unknown: any wanted provider then reads as a change.
  }
  return {
    ...seat,
    agentConfig: seat.agentConfig ?? config,
    occupant: { number: 1, config, generation: seat.generation ?? 0, boundAt: seat.createdAt },
  };
}

// Applies a runtime edit to each seat and commits the results unless dryRun. Edits replace whole
// records, so an edit applied to a seat that changed meanwhile is applied to the current record.
async function editSeats(
  swarmId: string | undefined,
  references: string[],
  dryRun: boolean,
  edit: (seat: AgentRecord) => AgentRecord,
  context: SeatContext,
): Promise<SeatView[]> {
  const stamped = new Map<string, AgentRecord>();
  for (const seat of resolveSeats(swarmId, references)) {
    stamped.set(seat.id, await withOccupantStamp(seat, context));
  }
  const preview = [...stamped.values()].map(edit);
  if (dryRun) return preview.map(seatView);
  const timestamp = now();
  const results: AgentRecord[] = [];
  await store.commit((state) => {
    results.length = 0;
    for (const before of stamped.values()) {
      results.push({ ...edit(restamped(state, before)), updatedAt: timestamp });
    }
    return results.map((record) => ({ op: "put" as const, collection: "agents" as const, record }));
  });
  return results.map(seatView);
}

// The seat as it is now, with the stamp withOccupantStamp observed if it still has none.
function restamped(state: Readonly<{ agents: AgentRecord[] }>, before: AgentRecord): AgentRecord {
  const current = state.agents.find((agent) => agent.id === before.id);
  if (!current) throw new Error(`Swarm seat disappeared: ${before.id}`);
  return {
    ...current,
    agentConfig: current.agentConfig ?? before.agentConfig,
    occupant: current.occupant ?? before.occupant,
  };
}

export type AgentConfigPatch = {
  [Key in keyof AgentConfig]-?: AgentConfig[Key] | null | undefined;
};

// A new agent on another provider has nothing to take its model or mode from. Paseo creates agents
// from "provider/model", and mode names do not transfer: Claude's "auto" approves through a classifier, while Codex's "auto" asks
// and its classifier mode is "auto-review". A guessed mode could stall an agent or let it act
// without asking. A seat with no agent yet starts from its spec alone, so it always needs
// provider/model, and needs a mode only when an edit moves it to another provider.
export function assertBootable(
  seats: AgentRecord[],
  before: ReadonlyMap<string, AgentRecord>,
): void {
  const incomplete = seats.filter((seat) => {
    const wanted = seat.agentConfig?.provider;
    const reserved = seat.paseoAgentId === null;
    if (reserved && !wanted?.includes("/")) return true;
    const from = reserved
      ? before.get(seat.id)?.agentConfig?.provider
      : currentOccupant(seat).config.provider;
    if (!wanted || (from && providerFamily(from) === providerFamily(wanted))) return false;
    return !wanted.includes("/") || !seat.agentConfig?.modeId;
  });
  if (incomplete.length === 0) return;
  throw new Error(
    "A seat's next agent needs provider/model, and a mode when the seat moves to another provider: " +
      incomplete
        .map((seat) => `${agentQualifiedName(seat)} (${seat.agentConfig?.provider})`)
        .join(", "),
  );
}

export async function updateSeats(
  input: {
    swarmId?: string;
    seats: string[];
    agentConfig: Partial<AgentConfigPatch>;
    dryRun: boolean;
  },
  context: SeatContext,
): Promise<SeatView[]> {
  const patch = input.agentConfig;
  const edit = (seat: AgentRecord): AgentRecord => {
    const agentConfig: Record<string, unknown> = { ...seat.agentConfig };
    if (patch.provider) {
      const from = seat.agentConfig?.provider ?? currentOccupant(seat).config.provider;
      for (const field of settingsLostOnProviderChange(from, patch.provider)) {
        delete agentConfig[field];
      }
    }
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete agentConfig[key];
      else if (value !== undefined) agentConfig[key] = value;
    }
    return { ...seat, agentConfig: agentConfig as AgentConfig };
  };
  const stamped = new Map<string, AgentRecord>();
  for (const seat of resolveSeats(input.swarmId, input.seats)) {
    stamped.set(seat.id, await withOccupantStamp(seat, context));
  }
  const preview = [...stamped.values()].map(edit);
  assertBootable(preview, stamped);
  if (input.dryRun) return preview.map(seatView);
  // The agent block of each seat in swarm.yaml changes with it, one swarm at a time.
  const edited: AgentRecord[] = [];
  for (const swarmId of new Set(preview.map((seat) => seat.swarmId!))) {
    const changes = await mutateSpec(swarmId, (state) => {
      const seats = [...stamped.values()]
        .filter((seat) => seat.swarmId === swarmId)
        .map((before) => edit(restamped(state, before)));
      assertBootable(seats, stamped);
      return seats.map((seat) => ({ kind: "agent" as const, seat }));
    });
    edited.push(...changes.map((change) => change.seat));
  }
  const ids = new Set(edited.map((seat) => seat.id));
  return store
    .read()
    .agents.filter((seat) => ids.has(seat.id))
    .map(seatView);
}

// A reset asks for a fresh agent with the same config. Cancelling one that has not taken effect
// yet lines the seat's generation back up with its occupant's.
export function resetSeats(
  input: { swarmId?: string; seats: string[]; cancel: boolean; dryRun: boolean },
  context: SeatContext,
): Promise<SeatView[]> {
  return editSeats(
    input.swarmId,
    input.seats,
    input.dryRun,
    (seat) => {
      const occupant = currentOccupant(seat);
      return {
        ...seat,
        generation: input.cancel ? occupant.generation : occupant.generation + 1,
      };
    },
    context,
  );
}

// Planners read every seat; anyone else reads their own seat and the seats under it.
function assertCanReadHistory(seat: AgentRecord, actorName: string): void {
  const actor = findSeat(seat.swarmId, actorName);
  if (actor.roleClass === "planner") return;
  const actorReference = agentQualifiedName(actor);
  const seatReference = agentQualifiedName(seat);
  if (seatReference === actorReference || seatReference.startsWith(`${actorReference}.`)) return;
  throw new Error(`Agent ${actorReference} cannot read the history of seat ${seatReference}`);
}

export interface SeatHistoryEntrySummary {
  entryId: string;
  type: string;
  text: string;
  truncated: boolean;
  totalChars: number;
}

export interface SeatHistory {
  seat: string;
  occupant: number;
  paseoAgentId: string;
  entries: SeatHistoryEntrySummary[];
  nextBefore: string | null;
}

export interface SeatHistoryEntryDetail {
  seat: string;
  occupant: number;
  paseoAgentId: string;
  entryId: string;
  type: string;
  text: string;
  offset: number;
  retainedChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  timelineTruncated: boolean;
}

const HISTORY_TEXT_LIMIT = 4000;
const HISTORY_ENTRY_DEFAULT_MAX_CHARS = 32_000;
const HISTORY_ENTRY_MAX_CHARS = 100_000;
const HISTORY_ENTRY_LOOKUP_WINDOW = 16;
// Matches markers inserted by Paseo's underlying timeline content limiter
// (`…[truncated 123.4 KB]` for clipped strings, `…[truncated]` for clipped depth).
const TIMELINE_TRUNCATION_MARKER_RE = /…\[truncated(?: [0-9.]+ (?:B|KB|MB))?\]/;

function entryText(item: { type: string } & Record<string, unknown>): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return String(item.text ?? "");
    case "tool_call":
      return `${String(item.name ?? "tool")} (${String(item.status ?? "unknown")})`;
    case "error":
    case "notification":
      return String(item.message ?? "");
    default:
      return "";
  }
}

function hasTimelineTruncationMarker(value: unknown, depth = 0): boolean {
  if (depth > 32 || value === null || value === undefined) return false;
  if (typeof value === "string") return TIMELINE_TRUNCATION_MARKER_RE.test(value);
  if (Array.isArray(value)) {
    return value.some((element) => hasTimelineTruncationMarker(element, depth + 1));
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((child) =>
      hasTimelineTruncationMarker(child, depth + 1),
    );
  }
  return false;
}

function entryFullText(item: { type: string } & Record<string, unknown>): string {
  if (item.type !== "tool_call") return entryText(item);
  const header = entryText(item);
  const parts = [header];
  if (item.detail !== undefined && item.detail !== null) {
    parts.push(
      typeof item.detail === "string" ? item.detail : JSON.stringify(item.detail, null, 2),
    );
  }
  if (item.error !== undefined && item.error !== null) {
    parts.push(
      `error: ${typeof item.error === "string" ? item.error : JSON.stringify(item.error, null, 2)}`,
    );
  }
  return parts.join("\n");
}

function timelineEntrySeqRange(
  entry: Record<string, unknown>,
  fallbackIndex: number,
): { seqStart: number; seqEnd: number } {
  let seqStart = fallbackIndex;
  if (typeof entry.seqStart === "number") {
    seqStart = entry.seqStart;
  } else if (typeof entry.seq === "number") {
    seqStart = entry.seq;
  }
  const seqEnd = typeof entry.seqEnd === "number" ? entry.seqEnd : seqStart;
  return { seqStart, seqEnd };
}

function formatEntryId(epoch: string, seqStart: number, seqEnd: number): string {
  return `${seqStart}-${seqEnd}@${epoch}`;
}

function parseEntryId(entryId: string): { epoch: string; seqStart: number; seqEnd: number } {
  const at = entryId.indexOf("@");
  if (at <= 0) throw new Error(`Invalid transcript entryId: ${entryId}`);
  const rangePart = entryId.slice(0, at);
  const epoch = entryId.slice(at + 1);
  const dash = rangePart.indexOf("-");
  if (dash <= 0) throw new Error(`Invalid transcript entryId: ${entryId}`);
  const seqStart = Number(rangePart.slice(0, dash));
  const seqEnd = Number(rangePart.slice(dash + 1));
  if (
    !Number.isInteger(seqStart) ||
    seqStart < 0 ||
    !Number.isInteger(seqEnd) ||
    seqEnd < seqStart
  ) {
    throw new Error(`Invalid transcript entryId: ${entryId}`);
  }
  return { epoch, seqStart, seqEnd };
}

function resolveSeatHistoryOccupant(input: {
  swarmId?: string;
  seat: string;
  actorName?: string;
  occupant?: number;
}): { seat: AgentRecord; occupant: { number: number; paseoAgentId: string } } {
  const seat = findSeat(input.swarmId, input.seat, true);
  if (input.actorName) assertCanReadHistory(seat, input.actorName);
  const occupants: Array<{ number: number; paseoAgentId: string }> = [
    ...(seat.pastOccupants ?? []),
    ...(seat.paseoAgentId === null
      ? []
      : [{ number: currentOccupant(seat).number, paseoAgentId: seat.paseoAgentId }]),
  ];
  const occupant =
    input.occupant === undefined
      ? occupants.at(-1)
      : occupants.find((candidate) => candidate.number === input.occupant);
  if (!occupant) {
    throw new Error(
      input.occupant === undefined
        ? `Seat ${agentQualifiedName(seat)} has no agent yet`
        : `Seat ${agentQualifiedName(seat)} has no occupant ${input.occupant}`,
    );
  }
  return { seat, occupant };
}

// Pages an occupant's transcript from Paseo's provider-agnostic timeline, newest first: the
// current one by default, or an earlier one by number. Earlier occupants are archived, and the
// daemon reads their history without resuming their sessions.
export async function readSeatHistory(
  input: {
    swarmId?: string;
    seat: string;
    actorName?: string;
    occupant?: number;
    before?: string;
    limit: number;
  },
  context: SeatContext,
): Promise<SeatHistory> {
  const { seat, occupant } = resolveSeatHistoryOccupant(input);
  const cursor = input.before ? (JSON.parse(input.before) as { epoch: string; seq: number }) : null;
  const paseo = await seatPaseo(seat, context);
  const page = await paseo.agents.ref(occupant.paseoAgentId).timeline.refetch({
    direction: cursor ? "before" : "tail",
    ...(cursor ? { cursor } : {}),
    limit: input.limit,
  });
  const epoch =
    typeof (page as { epoch?: unknown }).epoch === "string"
      ? (page as { epoch: string }).epoch
      : (page.startCursor?.epoch ?? cursor?.epoch ?? "");
  const entries = page.entries
    .map((entry, index) => {
      const item = entry.item as { type: string } & Record<string, unknown>;
      const preview = entryText(item);
      const full = entryFullText(item);
      const { seqStart, seqEnd } = timelineEntrySeqRange(
        entry as unknown as Record<string, unknown>,
        index,
      );
      const truncated = preview.length > HISTORY_TEXT_LIMIT || full.length > preview.length;
      return {
        entryId: formatEntryId(epoch, seqStart, seqEnd),
        type: item.type,
        text:
          preview.length > HISTORY_TEXT_LIMIT
            ? `${preview.slice(0, HISTORY_TEXT_LIMIT)}… [truncated]`
            : preview,
        truncated,
        totalChars: full.length,
      };
    })
    .filter((entry) => entry.text.length > 0)
    .toReversed();
  return {
    seat: agentQualifiedName(seat),
    occupant: occupant.number,
    paseoAgentId: occupant.paseoAgentId,
    entries,
    nextBefore: page.hasOlder && page.startCursor ? JSON.stringify(page.startCursor) : null,
  };
}

function pageEpoch(page: Record<string, unknown>): string | null {
  if (typeof page.epoch === "string") return page.epoch;
  const startCursor = page.startCursor as { epoch?: unknown } | null | undefined;
  if (startCursor && typeof startCursor.epoch === "string") return startCursor.epoch;
  return null;
}

function assertPageMatchesEpoch(
  page: Record<string, unknown>,
  targetEpoch: string,
  entryId: string,
  seatLabel: string,
): void {
  const actualEpoch = pageEpoch(page);
  if (page.staleCursor === true || (actualEpoch !== null && actualEpoch !== targetEpoch)) {
    throw new Error(
      `Stale transcript entry ${entryId} for seat ${seatLabel} (timeline epoch changed; list again with swarm_transcript_list)`,
    );
  }
}

// Reads the retained Paseo timeline representation of one transcript entry (with optional
// character slicing), using the seat, occupant, and entryId returned by readSeatHistory.
export async function readSeatHistoryEntry(
  input: {
    swarmId?: string;
    seat: string;
    actorName?: string;
    occupant?: number;
    entryId: string;
    offset?: number;
    maxChars?: number;
  },
  context: SeatContext,
): Promise<SeatHistoryEntryDetail> {
  const { seat, occupant } = resolveSeatHistoryOccupant(input);
  const seatLabel = agentQualifiedName(seat);
  const target = parseEntryId(input.entryId);
  const timeline = (await seatPaseo(seat, context)).agents.ref(occupant.paseoAgentId).timeline;

  const findTarget = (entries: ReadonlyArray<Record<string, unknown>>) => {
    let byStart: Record<string, unknown> | undefined;
    for (let i = 0; i < entries.length; i++) {
      const candidate = entries[i]!;
      const { seqStart, seqEnd } = timelineEntrySeqRange(candidate, i);
      if (seqStart === target.seqStart && seqEnd === target.seqEnd) return candidate;
      if (seqStart === target.seqStart && !byStart) byStart = candidate;
    }
    return byStart;
  };

  let matched: Record<string, unknown> | undefined;
  const beforePage = await timeline.refetch({
    direction: "before",
    cursor: { epoch: target.epoch, seq: target.seqEnd + 1 },
    limit: HISTORY_ENTRY_LOOKUP_WINDOW,
  });
  assertPageMatchesEpoch(
    beforePage as unknown as Record<string, unknown>,
    target.epoch,
    input.entryId,
    seatLabel,
  );
  matched = findTarget(beforePage.entries as unknown as ReadonlyArray<Record<string, unknown>>);

  if (!matched) {
    const fallbackPage =
      target.seqStart > 0
        ? await timeline.refetch({
            direction: "after",
            cursor: { epoch: target.epoch, seq: target.seqStart - 1 },
            limit: HISTORY_ENTRY_LOOKUP_WINDOW,
          })
        : await timeline.refetch({ direction: "tail", limit: 0 });
    assertPageMatchesEpoch(
      fallbackPage as unknown as Record<string, unknown>,
      target.epoch,
      input.entryId,
      seatLabel,
    );
    matched = findTarget(fallbackPage.entries as unknown as ReadonlyArray<Record<string, unknown>>);
  }

  if (!matched) {
    throw new Error(`Unknown transcript entry ${input.entryId} for seat ${seatLabel}`);
  }

  const item = matched.item as { type: string } & Record<string, unknown>;
  const full = entryFullText(item);
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const maxChars = Math.min(
    HISTORY_ENTRY_MAX_CHARS,
    Math.max(1, Math.floor(input.maxChars ?? HISTORY_ENTRY_DEFAULT_MAX_CHARS)),
  );
  const text = full.slice(offset, offset + maxChars);
  const nextPos = offset + text.length;
  const hasMore = nextPos < full.length;
  const timelineTruncated = hasTimelineTruncationMarker(item);

  return {
    seat: seatLabel,
    occupant: occupant.number,
    paseoAgentId: occupant.paseoAgentId,
    entryId: input.entryId,
    type: item.type,
    text,
    offset,
    retainedChars: full.length,
    hasMore,
    nextOffset: hasMore ? nextPos : null,
    timelineTruncated,
  };
}
