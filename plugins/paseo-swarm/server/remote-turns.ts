import type { PluginHookContext, PluginLifecycleEvents } from "@getpaseo/plugin/server";
import { mailboxMessageStatus } from "../shared/models";
import { forgetHostRoute, hostUnreachable, seatPaseo } from "./hosts";
import { store } from "./state";

// Turn hooks fire only for agents on this daemon; a connected host does not forward its own
// (docs/connected-hosts.md). A remote seat's turn end is observed instead by waiting on its agent
// through the host's routed API, from each send that may start a turn until that turn settles.

type TurnContext = Pick<PluginHookContext, "paseo">;
type TurnEnded = Pick<PluginLifecycleEvents["agent.turn_ended"], "outcome" | "turnTimeline">;

export type RemoteTurnHandler = (
  agent: { id: string },
  turn: TurnEnded,
  context: TurnContext,
) => Promise<void>;

// One wait per call, so the host answers before a proxy or the routed link gives up on it.
export const REMOTE_WAIT_MS = 10 * 60_000;
// A turn that waits on a permission keeps its turn open; it is asked again after this long.
export const PERMISSION_RECHECK_MS = 15_000;
// Failed waits in a row before the watch stops. A later send or a restart starts a new one. A wait
// that fails because the host is unreachable does not count: the turn may still end once it is
// back, and nothing else would report it.
export const MAX_WAIT_FAILURES = 5;

let handler: RemoteTurnHandler | null = null;
const watching = new Map<string, Promise<void>>();
let stopped = false;

export function onRemoteTurnEnded(next: RemoteTurnHandler | null): void {
  handler = next;
  stopped = next === null;
}

// Unref'd, so a watch never keeps the plugin process alive on its own.
const sleep = (ms: number) =>
  new Promise((resolve) => {
    (setTimeout(resolve, ms) as { unref?: () => void }).unref?.();
  });

// Watches a remote seat's agent until its current turn ends, once per agent at a time. A send
// made while a watch runs is covered by it: the host's wait includes turns dispatched before it
// answers.
export function watchRemoteTurn(paseoAgentId: string, context: TurnContext): Promise<void> {
  const current = watching.get(paseoAgentId);
  if (current) return current;
  const watch = waitForTurn(paseoAgentId, context).finally(() => watching.delete(paseoAgentId));
  watching.set(paseoAgentId, watch);
  return watch;
}

function seatOf(paseoAgentId: string) {
  return store.read().agents.find((seat) => seat.paseoAgentId === paseoAgentId && !seat.retired);
}

async function waitForTurn(paseoAgentId: string, context: TurnContext): Promise<void> {
  let failures = 0;
  for (;;) {
    if (stopped) return;
    const seat = seatOf(paseoAgentId);
    // The seat moved to another agent or retired; its rebinding handles the old agent's mail.
    if (!seat?.host) return;
    try {
      const paseo = await seatPaseo(seat, context);
      const agent = paseo.agents.ref(paseoAgentId);
      const result = await agent.waitForFinish(REMOTE_WAIT_MS);
      failures = 0;
      if (result.status === "timeout") continue;
      if (result.status === "permission") {
        await sleep(PERMISSION_RECHECK_MS);
        continue;
      }
      const turnTimeline = await lastTurn(paseoAgentId, context).catch(() => undefined);
      const outcome: TurnEnded["outcome"] =
        result.status === "error"
          ? { kind: "failed", error: { message: result.error ?? "The agent reported an error" } }
          : { kind: "completed" };
      await handler?.({ id: paseoAgentId }, { outcome, turnTimeline }, context);
      return;
    } catch (error) {
      forgetHostRoute(seat.host, error);
      if (hostUnreachable(error)) {
        await sleep(60_000);
        continue;
      }
      failures += 1;
      const detail = error instanceof Error ? error.message : String(error);
      if (failures >= MAX_WAIT_FAILURES) {
        console.warn(
          `[paseo-swarm] Stopped watching remote agent ${paseoAgentId} after ${failures} failed waits: ${detail}`,
        );
        return;
      }
      await sleep(Math.min(60_000, 2_000 * 2 ** failures));
    }
  }
}

// The items of the agent's latest turn, as a turn hook carries them for a local agent.
async function lastTurn(
  paseoAgentId: string,
  context: TurnContext,
): Promise<TurnEnded["turnTimeline"]> {
  const seat = seatOf(paseoAgentId);
  if (!seat) return undefined;
  const paseo = await seatPaseo(seat, context);
  const page = await paseo.agents
    .ref(paseoAgentId)
    .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  return page.entries.map((entry) => entry.item) as TurnEnded["turnTimeline"];
}

// After a restart, remote seats that were handed mail they have not finished a turn on are
// watched again, since no hook will report the turn that mail started.
export function resumeRemoteWatches(context: TurnContext): void {
  const messages = store.read().messages;
  for (const seat of store.read().agents) {
    if (!seat.host || seat.retired || seat.paseoAgentId === null) continue;
    const paseoAgentId = seat.paseoAgentId;
    const pending = messages.some(
      (message) =>
        message.deliveredToPaseoAgentId === paseoAgentId &&
        mailboxMessageStatus(message) === "delivered",
    );
    if (pending) void watchRemoteTurn(paseoAgentId, context);
  }
}

// For tests: the module outlives a single test's store. Waits in flight end when their host's
// route is released.
export function forgetRemoteWatches(): void {
  watching.clear();
}
