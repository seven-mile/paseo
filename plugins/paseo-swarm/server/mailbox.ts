import type { PaseoAgentSendOptions } from "@getpaseo/client";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { MailboxMessage, MailboxStatus, SwarmState } from "../shared/models";
import { agentQualifiedName, mailboxMessageStatus } from "../shared/models";
import { forgetHostRoute, hostUnreachable, seatPaseo } from "./hosts";
import { watchRemoteTurn } from "./remote-turns";
import { deliveryFailure, turnDigest } from "./prompts";
import { planSeat } from "./seat-policy";
import { occupantRunning, reconcileSeat, refreshStalePrompt } from "./seats";
import { randomUUID } from "node:crypto";
import { newMessage, type EnqueueInput } from "./mail";
import { readMailImages, sweepMailImages } from "./mail-images";
import { store, type SwarmChange } from "./state";

export { newMessage, type EnqueueInput };

// Sends the recipient refused before a message stops being retried. A send that could not reach a
// remote seat's host spends no attempt.
export const MAX_DELIVERY_ATTEMPTS = 5;
// How long mail for a seat on an unreachable host waits before Swarm tries the host again, first
// and at most. Each failed try doubles the wait.
export const HOST_RETRY_MIN_MS = 5_000;
export const HOST_RETRY_MAX_MS = 60_000;
// Settled (consumed or failed) messages kept for inspection; older ones are pruned.
export const SETTLED_MESSAGE_LIMIT = 1000;

// Turn rows wait while their manager is mid-turn, so a burst of child turn ends reaches the
// manager as one digest when its turn ends. A manager whose turn end Swarm never observes gets
// the digest steered into its turn after this long, as every turn notice was before digests.
export const DIGEST_HOLD_LIMIT_MS = 2 * 60_000;

// The daemon reports this when an earlier send with the same messageId was
// started but its outcome was never recorded, e.g. the daemon stopped mid-send.
const OUTCOME_UNKNOWN = "agent_request_outcome_unknown";

// The sender named on notices Swarm itself writes, such as a failed delivery.
const SWARM_SENDER = "swarm";

type MailboxContext = Pick<PluginHookContext, "paseo">;

function putMessage(record: MailboxMessage): SwarmChange {
  return { op: "put", collection: "messages", record };
}

// Settled rows past the limit, oldest first, counting the row about to be added.
function pruneSettled(state: Readonly<SwarmState>): SwarmChange[] {
  const settled = state.messages.filter((message) => {
    const status = mailboxMessageStatus(message);
    return status === "consumed" || status === "failed";
  });
  const excess = settled.length - SETTLED_MESSAGE_LIMIT;
  if (excess <= 0) return [];
  return settled
    .slice(0, excess)
    .map((message) => ({ op: "delete", collection: "messages", key: message.id }));
}

export async function enqueueMessage(input: EnqueueInput): Promise<MailboxMessage> {
  const message = newMessage(input);
  await store.commit((state) => [...pruneSettled(state), putMessage(message)]);
  return message;
}

function findMessage(id: string): MailboxMessage {
  const message = store.read().messages.find((candidate) => candidate.id === id);
  if (!message) throw new Error(`Unknown Swarm message: ${id}`);
  return message;
}

// Paseo agents with a turn in progress, from turn hooks and from sends that start or steer a
// turn. In memory only: after a restart every agent counts as idle, so held rows go out.
const runningAgents = new Set<string>();

export function noteTurnStarted(paseoAgentId: string): void {
  runningAgents.add(paseoAgentId);
}

export function noteTurnEnded(paseoAgentId: string): void {
  runningAgents.delete(paseoAgentId);
}

// For tests: the module outlives a single test's store.
export function forgetRunningTurns(): void {
  runningAgents.clear();
  stopHostRetries();
  hostRetriesStopped = false;
}

// Connected hosts that a send or a seat check could not reach, with when to try each again. Mail
// for a seat there stays queued and spends no attempts; flushes before then pass it by, so a view
// that flushes every few seconds does not hammer the host, and a timer flushes again when the wait
// is over, whether or not anyone is looking.
const downHosts = new Map<string, { retryAt: number; delay: number }>();
let hostRetryTimer: ReturnType<typeof setTimeout> | null = null;
// Set at teardown, so a flush still running then schedules no new retry.
let hostRetriesStopped = false;

function hostWaiting(serverId: string | undefined): boolean {
  if (!serverId) return false;
  const down = downHosts.get(serverId);
  return down !== undefined && Date.now() < down.retryAt;
}

function noteHostDown(serverId: string, error: unknown, context: MailboxContext): void {
  forgetHostRoute(serverId, error);
  const delay = Math.min(
    HOST_RETRY_MAX_MS,
    (downHosts.get(serverId)?.delay ?? HOST_RETRY_MIN_MS / 2) * 2,
  );
  downHosts.set(serverId, { retryAt: Date.now() + delay, delay });
  scheduleHostRetry(context);
}

function scheduleHostRetry(context: MailboxContext): void {
  if (hostRetryTimer) clearTimeout(hostRetryTimer);
  hostRetryTimer = null;
  if (hostRetriesStopped || downHosts.size === 0) return;
  const next = Math.min(...[...downHosts.values()].map((down) => down.retryAt));
  hostRetryTimer = setTimeout(
    () => {
      hostRetryTimer = null;
      flushMailbox(context).catch((error) => {
        console.warn("[paseo-swarm] Retrying mail for unreachable hosts failed:", error);
      });
    },
    Math.max(0, next - Date.now()),
  );
  (hostRetryTimer as { unref?: () => void }).unref?.();
}

// Whether any queued mail is for a seat on another host.
export function hasRemoteQueuedMail(): boolean {
  const state = store.read();
  return state.messages.some(
    (message) =>
      mailboxMessageStatus(message) === "queued" &&
      state.agents.some((agent) => agent.id === message.recipientAgentId && agent.host),
  );
}

// Stops retries for unreachable hosts, at teardown.
export function stopHostRetries(): void {
  hostRetriesStopped = true;
  if (hostRetryTimer) clearTimeout(hostRetryTimer);
  hostRetryTimer = null;
  downHosts.clear();
}

function unreachableNote(host: string): string {
  return `Host ${host} is unreachable; Swarm delivers this message when the host is back.`;
}

// One send to the daemon: a single message, or every turn row of a digest.
interface Delivery {
  messages: MailboxMessage[];
  messageId: string;
  prompt: string;
  // A person's message carries its images and attachments; a digest carries none.
  images?: MailboxMessage["images"];
  attachments?: MailboxMessage["attachments"];
}

async function settle(
  messages: MailboxMessage[],
  change: (current: MailboxMessage) => Partial<MailboxMessage>,
): Promise<MailboxStatus> {
  const ids = new Set(messages.map((message) => message.id));
  let status!: MailboxStatus;
  await store.commit((state) => {
    const current = state.messages.filter((candidate) => ids.has(candidate.id));
    if (current.length !== ids.size) throw new Error("Unknown Swarm message in delivery");
    const settled = current.map((message) => Object.assign({}, message, change(message)));
    status = mailboxMessageStatus(settled[0]);
    return settled.map(putMessage);
  });
  return status;
}

async function deliver(delivery: Delivery, context: MailboxContext): Promise<MailboxStatus> {
  const [head] = delivery.messages;
  const recipient = store.read().agents.find((agent) => agent.id === head.recipientAgentId);
  if (!recipient || recipient.retired) {
    const status = await settle(delivery.messages, () => ({
      lastError: `Recipient is no longer an active Swarm agent: ${head.recipientName}`,
      failedAt: new Date().toISOString(),
    }));
    await tellSenders(delivery.messages, context);
    return status;
  }
  const paseoAgentId = recipient.paseoAgentId;
  // syncSeat starts a reserved seat's agent before its mail goes out; a seat it could not start
  // keeps its mail queued.
  if (paseoAgentId === null) return "queued";
  const wasRunning = runningAgents.has(paseoAgentId);
  // Marked before the send so a turn end that races the send's reply still clears it.
  runningAgents.add(paseoAgentId);
  try {
    // messageId makes the daemon deduplicate a retry of a send that already landed.
    const paseo = await seatPaseo(recipient, context);
    await paseo.agents.ref(paseoAgentId).send(delivery.prompt, {
      messageId: delivery.messageId,
      activeTurnBehavior: "steer",
      ...(delivery.images?.length ? { images: readMailImages(delivery.images) } : {}),
      ...(delivery.attachments?.length
        ? { attachments: delivery.attachments as PaseoAgentSendOptions["attachments"] }
        : {}),
    });
    // No turn hook reports a remote agent's turn, so Swarm waits on its host for the turn end.
    if (recipient.host) {
      downHosts.delete(recipient.host);
      void watchRemoteTurn(paseoAgentId, context);
    }
    const deliveredAt = new Date().toISOString();
    return settle(delivery.messages, (message) => ({
      attempts: message.attempts + 1,
      lastError: null,
      deliveredAt,
      deliveredToPaseoAgentId: paseoAgentId,
    }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail === OUTCOME_UNKNOWN) {
      // Resending under a new id could deliver it twice; the earlier send most
      // likely reached the agent, so record it as delivered and say why.
      if (recipient.host) void watchRemoteTurn(paseoAgentId, context);
      const deliveredAt = new Date().toISOString();
      return settle(delivery.messages, (message) => ({
        attempts: message.attempts + 1,
        lastError: "Delivery outcome unknown after an interrupted send; not resent.",
        deliveredAt,
        deliveredToPaseoAgentId: paseoAgentId,
      }));
    }
    // The send started no turn, so the agent is as busy as it was before.
    if (!wasRunning) runningAgents.delete(paseoAgentId);
    if (recipient.host && hostUnreachable(error)) {
      // The host never answered, so the send may go again once it is back; its messageId keeps a
      // send that did land from landing twice.
      noteHostDown(recipient.host, error, context);
      const host = recipient.host;
      return settle(delivery.messages, () => ({ lastError: unreachableNote(host) }));
    }
    const failedAt = new Date().toISOString();
    const status = await settle(delivery.messages, (message) => ({
      attempts: message.attempts + 1,
      lastError: detail,
      ...(message.attempts + 1 >= MAX_DELIVERY_ATTEMPTS ? { failedAt } : {}),
    }));
    if (status === "failed") await tellSenders(delivery.messages, context);
    return status;
  }
}

// A seat whose message failed for good hears about it, so it does not wait on a reply that will
// never come. A person sees failed mail in the seat's panel. Turn rows are reports, not requests,
// so their sender is not told.
async function tellSenders(messages: MailboxMessage[], context: MailboxContext): Promise<void> {
  const state = store.read();
  let told = false;
  for (const message of messages) {
    if (message.kind === "runtime") continue;
    const failed = state.messages.find((candidate) => candidate.id === message.id) ?? message;
    const recipient = state.agents.find((agent) => agent.id === message.recipientAgentId);
    const sender = state.agents.find(
      (agent) =>
        !agent.retired &&
        agent.id !== message.recipientAgentId &&
        (!recipient || agent.swarmId === recipient.swarmId) &&
        agentQualifiedName(agent) === message.senderName,
    );
    if (!sender) continue;
    await enqueueMessage({
      recipientAgentId: sender.id,
      recipientName: agentQualifiedName(sender),
      senderName: SWARM_SENDER,
      taskId: message.taskId,
      kind: "team",
      render: (id) =>
        deliveryFailure({
          id,
          reader: agentQualifiedName(sender),
          messageId: message.id,
          recipient: message.recipientName,
          taskId: message.taskId,
          error: failed.lastError ?? "unknown error",
        }),
    });
    told = true;
  }
  // Delivered by the next flush, which waits for this one to finish.
  if (told) void flushMailbox(context).catch(() => undefined);
}

function digestDelivery(rows: MailboxMessage[], batchId: string): Delivery {
  return {
    messages: rows,
    messageId: batchId,
    prompt: turnDigest({ manager: rows[0].recipientName, rows: rows.map((row) => row.prompt) }),
  };
}

// The next send for one recipient's queue, or null while its turn rows are held. A digest's
// rows are fixed under a batch id before the first send, so a retry resends the same digest
// under the same messageId; rows that arrive later go in the next digest.
async function nextDelivery(queue: MailboxMessage[]): Promise<Delivery | null> {
  const [head] = queue;
  if (head.kind !== "runtime") {
    return {
      messages: [head],
      messageId: head.id,
      prompt: head.prompt,
      images: head.images,
      attachments: head.attachments,
    };
  }
  if (head.batchId) {
    return digestDelivery(
      queue.filter((message) => message.batchId === head.batchId),
      head.batchId,
    );
  }
  let end = 0;
  while (end < queue.length && queue[end].kind === "runtime" && !queue[end].batchId) end += 1;
  const rows = queue.slice(0, end);
  // A later message wakes the manager anyway, so the rows ahead of it go first.
  const followedByMessage = end < queue.length;
  const recipient = store.read().agents.find((agent) => agent.id === head.recipientAgentId);
  const held =
    !followedByMessage &&
    recipient?.paseoAgentId != null &&
    runningAgents.has(recipient.paseoAgentId) &&
    Date.now() - Date.parse(head.createdAt) < DIGEST_HOLD_LIMIT_MS;
  if (held) return null;
  const batchId = `digest-${randomUUID()}`;
  const ids = new Set(rows.map((row) => row.id));
  await store.commit((state) =>
    state.messages
      .filter((message) => ids.has(message.id))
      .map((message) => putMessage({ ...message, batchId })),
  );
  const batched = store.read().messages.filter((message) => ids.has(message.id));
  return digestDelivery(batched, batchId);
}

function queuedFor(recipientAgentId: string): MailboxMessage[] {
  return store
    .read()
    .messages.filter(
      (message) =>
        message.recipientAgentId === recipientAgentId && mailboxMessageStatus(message) === "queued",
    );
}

// Mail is what wakes a seat, so this is where a seat's agent is brought in line with the seat:
// started, changed in place, swapped for an earlier or a new agent, never woken while it does not
// fit, and given the current standing prompt if its own is older. A running agent finishes its
// turn before it is changed; a prompt refresh is steered into it. Returns the queue to deliver, or
// null to hold it. Replacement puts
// the rows the old agent never finished back in the queue, ahead of the rest.
async function syncSeat(
  queue: MailboxMessage[],
  context: MailboxContext,
): Promise<MailboxMessage[] | null> {
  const [head] = queue;
  const seat = store.read().agents.find((agent) => agent.id === head.recipientAgentId);
  if (!seat || seat.retired) return queue;
  // The mail stays queued without spending send attempts, so a provider that is down for a
  // while does not fail the message; every later flush tries again.
  const hold = async (problem: string, error: unknown) => {
    if (seat.host && hostUnreachable(error)) {
      noteHostDown(seat.host, error, context);
      const host = seat.host;
      await settle([head], () => ({ lastError: unreachableNote(host) }));
      return null;
    }
    const detail = error instanceof Error ? error.message : String(error);
    await settle([head], () => ({
      lastError: `${problem} seat ${agentQualifiedName(seat)}: ${detail}`,
    }));
    return null;
  };
  if (planSeat(seat).kind !== "keep") {
    try {
      // Paseo's own status, not runningAgents: a turn end Swarm missed must not hold the seat
      // forever.
      if (await occupantRunning(seat, context)) return null;
    } catch (error) {
      return hold("Could not check the agent in", error);
    }
    try {
      await reconcileSeat(seat, context);
    } catch (error) {
      return hold("Could not update the agent in", error);
    }
  }
  const synced = store.read().agents.find((agent) => agent.id === seat.id);
  try {
    if (synced) await refreshStalePrompt(synced, context);
  } catch (error) {
    return hold("Could not refresh the standing prompt of", error);
  }
  return queuedFor(seat.id);
}

let flushing: Promise<unknown> = Promise.resolve();

function serialized<T>(work: () => Promise<T>): Promise<T> {
  const result = flushing.catch(() => undefined).then(work);
  flushing = result;
  return result;
}

// Delivers queued messages oldest first. A recipient whose send fails, or whose turn rows are
// held, keeps its later messages queued too, so each agent receives its mail in order. Mail for a
// seat on a host that was unreachable waits for that host's retry time.
export function flushMailbox(context: MailboxContext): Promise<void> {
  return serialized(async () => {
    const queues = new Map<string, MailboxMessage[]>();
    for (const message of store.read().messages) {
      if (mailboxMessageStatus(message) !== "queued") continue;
      const queue = queues.get(message.recipientAgentId) ?? [];
      queue.push(message);
      queues.set(message.recipientAgentId, queue);
    }
    const tried = new Set<string>();
    try {
      for (let queue of queues.values()) {
        const host = store
          .read()
          .agents.find((agent) => agent.id === queue[0].recipientAgentId)?.host;
        if (hostWaiting(host)) continue;
        if (host) tried.add(host);
        const synced = await syncSeat(queue, context);
        if (!synced) continue;
        queue = synced;
        while (queue.length > 0) {
          const delivery = await nextDelivery(queue);
          if (!delivery) break;
          if ((await deliver(delivery, context)) === "queued") break;
          const sent = new Set(delivery.messages.map((message) => message.id));
          queue = queue.filter((message) => !sent.has(message.id));
        }
      }
      sweepMailImages(store.read().messages);
    } finally {
      settleHostRetries(tried, context);
    }
  });
}

// After every flush, so a wake-up stays scheduled while any host that was down still has queued
// mail, whatever happened to other hosts or queues in the flush, and even when the timer fired a
// little before a host's retry time. A host no longer has an entry once it has no queued mail, or
// once a flush tried it and did not find it unreachable: its mail then waits like a local seat's.
// An entry whose time came during the flush, before its queue was reached, is due now.
function settleHostRetries(tried: ReadonlySet<string>, context: MailboxContext): void {
  const state = store.read();
  const hostsWithMail = new Set<string>();
  for (const message of state.messages) {
    if (mailboxMessageStatus(message) !== "queued") continue;
    const host = state.agents.find((agent) => agent.id === message.recipientAgentId)?.host;
    if (host) hostsWithMail.add(host);
  }
  const now = Date.now();
  for (const [host, down] of downHosts) {
    if (!hostsWithMail.has(host) || (tried.has(host) && down.retryAt <= now)) {
      downHosts.delete(host);
    }
  }
  scheduleHostRetry(context);
}

// Enqueues, then tries to deliver everything queued, this message included.
export async function sendThroughMailbox(
  input: EnqueueInput,
  context: MailboxContext,
): Promise<MailboxMessage> {
  const message = await enqueueMessage(input);
  await flushMailbox(context);
  return findMessage(message.id);
}

// A completed turn of the Paseo agent that received a message had the chance to
// read it, whether the message started that turn or was steered into it.
export async function markConsumed(paseoAgentId: string): Promise<void> {
  const pending = store
    .read()
    .messages.filter(
      (message) =>
        message.deliveredToPaseoAgentId === paseoAgentId &&
        mailboxMessageStatus(message) === "delivered",
    );
  if (pending.length === 0) return;
  const consumedAt = new Date().toISOString();
  await store.commit(() => pending.map((message) => putMessage({ ...message, consumedAt })));
}
