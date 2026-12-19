import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { syncAuthoredArtifacts } from "./server/artifacts";
import {
  flushMailbox,
  hasRemoteQueuedMail,
  markConsumed,
  noteTurnEnded,
  noteTurnStarted,
  stopHostRetries,
} from "./server/mailbox";
import { migrateStore } from "./server/migration";
import { notifyManager, registerOperations } from "./server/operations";
import { releaseHosts } from "./server/hosts";
import { onRemoteTurnEnded, resumeRemoteWatches } from "./server/remote-turns";
import { declareSeatLabels } from "./server/seats";
import { recoverIntents } from "./server/spec";
import { summarizeTurn } from "./server/turns";

export default function contribute(server: PluginServerContext) {
  // A store from before swarms is migrated before any request or hook reads it, and seat changes
  // a crash left half written are settled. A failure fails every request with its error, rather
  // than serving records from before the migration.
  const ready = migrateStore().then(() => recoverIntents());
  ready.catch((error) => {
    console.error("[paseo-swarm] Could not prepare Swarm state", error);
  });
  // Plugins get a Paseo connection only with a request or a hook, so agents started by an older
  // Swarm get the labels it declared since at the first one after startup. A failure is retried at
  // the next; nothing waits for it.
  let declared: Promise<unknown> | null = null;
  const declare = (context: PluginHandlerContext) => {
    declared ??= declareSeatLabels(context).then(
      () => {
        resumeRemoteWatches(context);
        // Mail a restart left queued for a seat on another host goes out now, and a host still
        // down gets its retry timer, so the mail does not wait for a view or a turn to flush it.
        if (hasRemoteQueuedMail()) {
          flushMailbox(context).catch((error) => {
            console.warn("[paseo-swarm] Could not resume mail for connected hosts", error);
          });
        }
        return undefined;
      },
      (error) => {
        declared = null;
        console.warn("[paseo-swarm] Could not declare seat labels", error);
      },
    );
  };
  registerOperations({
    handle(contract, handler) {
      // Swarm serves only request/response RPCs, so the RPC overload is the one to forward to.
      const rpcHandler = handler as (input: unknown, context: PluginHandlerContext) => unknown;
      server.handle(contract as PluginRpcContract, async (input, context) => {
        await ready;
        declare(context);
        return rpcHandler(input, context);
      });
    },
  });
  server.on("agent.turn_started", async (event) => {
    await ready;
    noteTurnStarted(event.agent.id);
  });
  const turnEnded = async (
    agent: { id: string },
    event: Parameters<typeof summarizeTurn>[0],
    context: PluginHandlerContext,
    remote: boolean,
  ) => {
    // Cleared first, so the flush below can deliver turn rows held for this agent.
    noteTurnEnded(agent.id);
    if (event.outcome.kind === "completed") await markConsumed(agent.id);
    await notifyManager(agent, summarizeTurn(event), context);
    // The author's artifacts are copied again when the turn changed them, so the copy readers
    // open is current as of its last turn. A copy that fails stays as it was. A remote seat's
    // files are on its host, which Swarm does not copy from.
    if (!remote) await syncAuthoredArtifacts(agent.id, context);
    // Any turn end is a chance to retry mail that earlier sends could not deliver,
    // including mail left queued when the daemon last stopped.
    await flushMailbox(context);
  };
  server.on("agent.turn_ended", async (event, context) => {
    await ready;
    declare(context);
    await turnEnded(event.agent, event, context, false);
  });
  onRemoteTurnEnded(async (agent, event, context) => {
    await ready;
    await turnEnded(agent, event, context, true);
  });
  return async () => {
    onRemoteTurnEnded(null);
    stopHostRetries();
    await releaseHosts();
  };
}
