import { test as base, expect, type Page } from "@playwright/test";
import { hideDeveloperToasts } from "./developer-ui.mjs";
import { DEV_METRO_SETUP_TIMEOUT_MS, startMetroServer } from "./global-setup";
import { startOutdatedDaemon, type OutdatedDaemon } from "./helpers/daemon-update";
import { startE2EWorker } from "./helpers/e2e-worker";
import { getE2EDaemonPort } from "./helpers/daemon-port";
import { buildCreateAgentPreferences, buildSeededHost } from "./helpers/daemon-registry";
import {
  createProjectPickerFixture,
  removeProjectPickerFixture,
  type ProjectPickerFixture,
} from "./helpers/project-picker-fixture";
import { connectSeedClient, type SeedDaemonClient } from "./helpers/seed-client";
import { createWithWorkspace, type WithWorkspace } from "./helpers/with-workspace";
import { SWARM_PLUGIN_ID } from "./helpers/plugin-execution-approval";

const EXTRA_HOSTS_KEY = "@paseo:e2e-extra-hosts";

interface TrackedProjectPickerFixture extends ProjectPickerFixture {
  rememberProjectId: (projectId: string) => void;
}

const swarmPromptPages = new WeakSet<Page>();

/**
 * Swarm fork: a host asks before running paseo-swarm's client code, the one built-in plugin with
 * client code. Allow it whenever it covers the control a spec is about to use, including fresh
 * installs and hosts that forget the choice when their plugins restart.
 */
async function allowSwarmPluginPrompts(page: Page): Promise<void> {
  if (swarmPromptPages.has(page)) return;
  swarmPromptPages.add(page);
  await page.addLocatorHandler(
    page.getByTestId("plugin-execution-approval-plugin").filter({ hasText: SWARM_PLUGIN_ID }),
    async () => {
      const allow = page.getByTestId("plugin-execution-approval-allow");
      // A setup window can open over the prompt; then dispatch the press so it still reaches Allow.
      // The handler can also fire while an answered prompt fades out and unmounts, so both
      // presses give up quickly instead of waiting for an Allow that is gone.
      await allow
        .click({ timeout: 2_000 })
        .catch(() => allow.dispatchEvent("click", undefined, { timeout: 2_000 }))
        .catch(() => undefined);
    },
    // A fading prompt can stay in the DOM after its answer. Don't wait for it to hide; if it
    // is still asking, the next action runs the handler again.
    { noWaitAfter: true },
  );
}

// Test setup is wired through an `auto: true` fixture rather than `test.beforeEach`.
// `test.beforeEach` declared at the top level of a non-test fixture file is unreliable
// across spec-file boundaries — Playwright sometimes skips it for the first test of a
// subsequent spec when multiple specs run in the same worker. Auto fixtures run
// reliably for every test that uses this `test` object.
const metroTest = base.extend({
  // Swarm fork: every page a spec opens allows the paseo-swarm prompt; see allowSwarmPluginPrompts.
  context: async ({ context }, provide) => {
    context.on("page", (opened) => void allowSwarmPluginPrompts(opened));
    await provide(context);
  },
  page: async ({ page }, provide) => {
    await allowSwarmPluginPrompts(page);
    await provide(page);
  },
  baseURL: async ({}, provide) => {
    const metroPort = process.env.E2E_METRO_PORT;
    if (!metroPort) {
      throw new Error("E2E_METRO_PORT not set - globalSetup must run first");
    }
    await provide(`http://localhost:${metroPort}`);
  },
});

const daemonTest = metroTest.extend<
  { projectOwnership: void },
  {
    e2eDaemonConfig: Record<string, unknown> | undefined;
    e2eDaemonEnvironment: Record<string, string>;
    e2eForkProviders: string[];
    e2eInjectPaseoTools: boolean;
    e2eWorker: void;
    e2eWorkerClient: SeedDaemonClient;
  }
>({
  e2eForkProviders: [[], { scope: "worker", option: true }],
  e2eInjectPaseoTools: [false, { scope: "worker", option: true }],
  e2eDaemonConfig: [undefined, { scope: "worker", option: true }],
  e2eDaemonEnvironment: [{}, { scope: "worker", option: true }],
  e2eWorker: [
    async (
      { e2eDaemonConfig, e2eDaemonEnvironment, e2eForkProviders, e2eInjectPaseoTools },
      provide,
      workerInfo,
    ) => {
      const worker = await startE2EWorker(workerInfo.workerIndex, {
        daemonConfig: e2eDaemonConfig,
        environment: e2eDaemonEnvironment,
        forkProviders: e2eForkProviders,
        injectPaseoTools: e2eInjectPaseoTools,
      });
      try {
        await provide();
      } finally {
        await worker.close();
      }
    },
    { scope: "worker", auto: true },
  ],
  e2eWorkerClient: [
    async ({ e2eWorker }, provide) => {
      void e2eWorker;
      const client = await connectSeedClient();
      try {
        await provide(client);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
    { scope: "worker" },
  ],
  projectOwnership: [
    async ({ e2eWorkerClient }, provide, testInfo) => {
      const before = new Set(
        (await e2eWorkerClient.fetchWorkspaces()).entries.map((workspace) => workspace.projectId),
      );

      await provide();

      const leaked = [
        ...new Set(
          (await e2eWorkerClient.fetchWorkspaces()).entries.map((workspace) => workspace.projectId),
        ),
      ].filter((projectId) => !before.has(projectId));
      for (const projectId of leaked) {
        await e2eWorkerClient.removeProject(projectId).catch(() => undefined);
      }
      if (leaked.length > 0) {
        const message = `Test leaked daemon project records: ${leaked.join(", ")}`;
        if (testInfo.status === testInfo.expectedStatus) throw new Error(message);
        await testInfo.attach("project-leaks", { body: message, contentType: "text/plain" });
      }
    },
    { auto: true },
  ],
});

const test = daemonTest.extend<{
  /** Specs start past first-run setup; onboarding specs opt out to see a fresh install. */
  e2eOnboardingCompleted: boolean;
  /** Seed the worker daemon and default app storage; fresh-install specs can opt out without changing worker fixtures. */
  e2eSeedDefaultHost: boolean;
  paseoE2ESetup: void;
  outdatedDaemon: OutdatedDaemon;
  desktopManagedOutdatedDaemon: OutdatedDaemon;
  relayConfigOutdatedDaemon: OutdatedDaemon;
  projectPickerFixture: TrackedProjectPickerFixture;
  withWorkspace: WithWorkspace;
}>({
  e2eOnboardingCompleted: [true, { option: true }],
  e2eSeedDefaultHost: [true, { option: true }],
  paseoE2ESetup: [
    async ({ page, e2eOnboardingCompleted, e2eSeedDefaultHost }, provide, testInfo) => {
      const daemonPort = getE2EDaemonPort();
      const metroPort = process.env.E2E_METRO_PORT;
      if (!metroPort) {
        throw new Error(
          "E2E_METRO_PORT is not set. Ensure Playwright `globalSetup` starts Metro and exports E2E_METRO_PORT.",
        );
      }

      // Hard guardrail: never allow tests to hit the developer's default daemon.
      // This blocks both HTTP and WS attempts to :6767 (before any navigation).
      await page.route(/:(6767)\b/, (route) => route.abort());
      await page.routeWebSocket(/:(6767)\b/, async (ws) => {
        await ws.close({ code: 1008, reason: "Blocked connection to localhost:6767 during e2e." });
      });

      await hideDeveloperToasts(page);

      const entries: string[] = [];

      page.on("console", (message) => {
        entries.push(`[console:${message.type()}] ${message.text()}`);
      });

      page.on("pageerror", (error) => {
        entries.push(`[pageerror] ${error.message}`);
      });

      if (e2eSeedDefaultHost) {
        const nowIso = new Date().toISOString();
        const seedNonce = Math.random().toString(36).slice(2);
        const serverId = process.env.E2E_SERVER_ID;
        if (!serverId) {
          throw new Error(
            "E2E_SERVER_ID is not set - expected from the Playwright worker fixture.",
          );
        }
        const testDaemon = buildSeededHost({
          serverId,
          endpoint: `127.0.0.1:${daemonPort}`,
          nowIso,
        });
        const createAgentPreferences = buildCreateAgentPreferences();

        await page.addInitScript(
          ({ daemon, preferences, seedNonce: nonce, extraHostsKey, onboardingCompleted }) => {
            // Swarm fork: paseo-swarm is the one built-in plugin with client code, so the app asks
            // before running it on a host. Specs start with it allowed on every registered host,
            // including hosts a spec adds before it reloads.
            const approvalsKey = "@paseo:plugin-execution-approvals";
            const approvals = JSON.parse(localStorage.getItem(approvalsKey) ?? "{}");
            const registered = JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]");
            for (const host of [daemon, ...registered]) {
              const hostApprovals = approvals[host.serverId] ?? {};
              if (!hostApprovals["paseo-swarm"]) {
                approvals[host.serverId] = { ...hostApprovals, "paseo-swarm": "approved" };
              }
            }
            localStorage.setItem(approvalsKey, JSON.stringify(approvals));

            // `addInitScript` runs on every navigation (including reloads). Some tests intentionally
            // override storage and reload; they can opt out of seeding for the *next* navigation by
            // setting this flag before the reload.
            const disableOnceKey = "@paseo:e2e-disable-default-seed-once";
            const disableValue = localStorage.getItem(disableOnceKey);
            if (disableValue) {
              localStorage.removeItem(disableOnceKey);
              if (disableValue === nonce) {
                return;
              }
            }

            localStorage.setItem("@paseo:e2e", "1");
            localStorage.setItem("@paseo:e2e-seed-nonce", nonce);

            const rawExtraHosts = localStorage.getItem(extraHostsKey);
            const extraHosts = rawExtraHosts ? JSON.parse(rawExtraHosts) : [];

            // Hard-reset anything that could point to a developer's real daemon.
            localStorage.setItem("@paseo:daemon-registry", JSON.stringify([daemon, ...extraHosts]));
            localStorage.removeItem("@paseo:settings");
            localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
            // New installs collapse finished turns; specs assert on the rows inside them, so they
            // start from the full chat unless they seed their own settings.
            if (!localStorage.getItem("@paseo:app-settings")) {
              localStorage.setItem("@paseo:app-settings", JSON.stringify({ chatDisplay: "full" }));
            }
            // The shared daemon often has no projects, which would open first-run setup over the app.
            if (onboardingCompleted && !localStorage.getItem("@paseo:onboarding")) {
              localStorage.setItem(
                "@paseo:onboarding",
                JSON.stringify({ completedAt: new Date(0).toISOString() }),
              );
            }
          },
          {
            daemon: testDaemon,
            preferences: createAgentPreferences,
            seedNonce,
            extraHostsKey: EXTRA_HOSTS_KEY,
            onboardingCompleted: e2eOnboardingCompleted,
          },
        );
      }

      await provide();

      if (entries.length > 0 && testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("browser-console", {
          body: entries.join("\n"),
          contentType: "text/plain",
        });
      }
    },
    { auto: true },
  ],
  outdatedDaemon: async ({}, provide) => {
    const daemon = await startOutdatedDaemon();
    await provide(daemon);
    await daemon.close();
  },
  desktopManagedOutdatedDaemon: async ({}, provide) => {
    const daemon = await startOutdatedDaemon({ desktopManaged: true });
    await provide(daemon);
    await daemon.close();
  },
  relayConfigOutdatedDaemon: async ({}, provide) => {
    const daemon = await startOutdatedDaemon({
      daemonStatusRpcCapability: false,
      relayConfigCapability: false,
    });
    await provide(daemon);
    await daemon.close();
  },
  projectPickerFixture: async ({}, provide) => {
    const resource = await createProjectPickerFixture();
    const { fixture } = resource;
    let projectId: string | null = null;
    try {
      await provide({
        ...fixture,
        rememberProjectId: (openedProjectId) => {
          projectId = openedProjectId;
        },
      });
    } finally {
      try {
        const client = await connectSeedClient();
        try {
          await removeProjectPickerFixture(client, fixture, projectId);
        } finally {
          await client.close();
        }
      } finally {
        await resource.removeDirectory();
      }
    }
  },
  withWorkspace: async ({ page }, provide) => {
    const handle = createWithWorkspace(page);
    await provide(handle.withWorkspace);
    await handle.cleanup();
  },
});

export interface DevMetroLease {
  port: string;
  origin: string;
  release(): Promise<void>;
}

/**
 * Returns a Metro dev-server port for specs that require a live Metro development bundle
 * (such as module evaluation recording or ad-hoc fixture entrypoints). Reuses the harness
 * Metro server when active, or starts an isolated Metro server on demand when the harness
 * serves a pre-built static web export.
 */
async function acquireDevMetroPort(options?: {
  warm?: boolean;
  includeLazyChunks?: boolean;
}): Promise<DevMetroLease> {
  if (!process.env.E2E_WEB_DIST_DIR?.trim()) {
    const port = process.env.E2E_METRO_PORT;
    if (!port) {
      throw new Error("E2E_METRO_PORT not set - globalSetup must run first");
    }
    return {
      port,
      origin: `http://localhost:${port}`,
      release: async () => undefined,
    };
  }
  const metro = await startMetroServer(options);
  const port = String(metro.port);
  return {
    port,
    origin: `http://localhost:${port}`,
    release: () => metro.close(),
  };
}

async function provideDevMetroOrigin(provide: (origin: string) => Promise<void>): Promise<void> {
  const lease = await acquireDevMetroPort({ warm: true, includeLazyChunks: false });
  try {
    await provide(lease.origin);
  } finally {
    await lease.release();
  }
}

const devBundleTest = test.extend<object, { devMetroOrigin: string }>({
  devMetroOrigin: [
    async ({}, provide) => {
      await provideDevMetroOrigin(provide);
    },
    { scope: "worker", timeout: DEV_METRO_SETUP_TIMEOUT_MS },
  ],
  e2eDaemonEnvironment: [
    async ({ devMetroOrigin }, provide) => {
      await provide(
        process.env.E2E_WEB_DIST_DIR?.trim() ? { PASEO_CORS_ORIGINS: devMetroOrigin } : {},
      );
    },
    { scope: "worker" },
  ],
  baseURL: async ({ devMetroOrigin }, provide) => {
    await provide(devMetroOrigin);
  },
});

export { acquireDevMetroPort, daemonTest, devBundleTest, test, metroTest, expect, type Page };
