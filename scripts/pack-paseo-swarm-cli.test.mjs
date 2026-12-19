import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { load as loadYaml } from "js-yaml";

import {
  ARCHIVE_FILENAME,
  CHECKSUMS_FILENAME,
  SWARM_PACKAGE_BASENAMES,
  resolveSwarmReleaseMetadata,
  validateSwarmVersion,
} from "./pack-paseo-swarm-cli.mjs";
import { stageManifest } from "./stage-paseo-swarm-packages.mjs";

const workflowUrl = new URL("../.github/workflows/release-swarm.yml", import.meta.url);

test("resolveSwarmReleaseMetadata derives version from swarm-v* tag pushes", () => {
  assert.deepEqual(
    resolveSwarmReleaseMetadata({
      eventName: "push",
      refName: "swarm-v0.18.2-swarm.1",
      packageVersion: "0.18.2",
      runNumber: "42",
    }),
    {
      version: "0.18.2-swarm.1",
      tag: "swarm-v0.18.2-swarm.1",
    },
  );

  assert.deepEqual(
    resolveSwarmReleaseMetadata({
      eventName: "push",
      refName: "swarm-v0.18.2",
      packageVersion: "0.18.2",
      runNumber: "42",
    }),
    {
      version: "0.18.2",
      tag: "swarm-v0.18.2",
    },
  );
});

test("resolveSwarmReleaseMetadata handles workflow_dispatch defaults and explicit inputs", () => {
  assert.deepEqual(
    resolveSwarmReleaseMetadata({
      eventName: "workflow_dispatch",
      packageVersion: "0.18.2",
      runNumber: "7",
    }),
    {
      version: "0.18.2-swarm.7",
      tag: "swarm-v0.18.2-swarm.7",
    },
  );

  assert.deepEqual(
    resolveSwarmReleaseMetadata({
      eventName: "workflow_dispatch",
      inputVersion: "0.18.2-swarm.3",
      packageVersion: "0.18.2",
      runNumber: "7",
    }),
    {
      version: "0.18.2-swarm.3",
      tag: "swarm-v0.18.2-swarm.3",
    },
  );

  assert.deepEqual(
    resolveSwarmReleaseMetadata({
      eventName: "workflow_dispatch",
      inputTag: "swarm-v0.18.2-swarm.9",
      packageVersion: "0.18.2",
      runNumber: "7",
    }),
    {
      version: "0.18.2-swarm.9",
      tag: "swarm-v0.18.2-swarm.9",
    },
  );
});

test("resolveSwarmReleaseMetadata rejects invalid versions and non-swarm tags", () => {
  assert.throws(
    () =>
      resolveSwarmReleaseMetadata({
        eventName: "push",
        refName: "v0.18.2",
        packageVersion: "0.18.2",
      }),
    /must start with "swarm-v"/,
  );

  assert.throws(
    () =>
      resolveSwarmReleaseMetadata({
        eventName: "workflow_dispatch",
        inputVersion: "0.18.2+build.1",
        packageVersion: "0.18.2",
      }),
    /exact semver without build metadata/,
  );

  assert.throws(() => validateSwarmVersion("0.18.2-swarm.01"), /exact semver/);
});

test("stageManifest rewrites all seven @getpaseo/* packages to @paseo-swarm/*", () => {
  const version = "0.18.2-swarm.1";
  const stagedCli = stageManifest(
    {
      name: "@getpaseo/cli",
      version: "0.18.2",
      private: true,
      scripts: { build: "node scripts/build.mjs" },
      dependencies: {
        "@getpaseo/client": "0.18.2",
        "@getpaseo/protocol": "0.18.2",
        "@getpaseo/server": "0.18.2",
      },
    },
    version,
  );

  assert.equal(stagedCli.name, "@paseo-swarm/cli");
  assert.equal(stagedCli.version, version);
  assert.equal(stagedCli.private, undefined);
  assert.equal(stagedCli.scripts, undefined);
  assert.deepEqual(stagedCli.bin, { "paseo-swarm": "bin/paseo" });
  assert.deepEqual(stagedCli.dependencies, {
    "@getpaseo/client": `npm:@paseo-swarm/client@${version}`,
    "@getpaseo/protocol": `npm:@paseo-swarm/protocol@${version}`,
    "@getpaseo/server": `npm:@paseo-swarm/server@${version}`,
  });
});

test("release-swarm.yml publishes every platform in one release after all builds pass", () => {
  const raw = readFileSync(workflowUrl, "utf8");
  const parsed = loadYaml(raw);

  assert.equal(parsed.name, "Release Paseo Swarm");
  assert.deepEqual(parsed.on.push.tags, ["swarm-v*"]);
  assert.ok(parsed.on.workflow_dispatch.inputs.tag.required);
  assert.equal(parsed.permissions.contents, "read");

  const publish = parsed.jobs.publish;
  assert.deepEqual(publish.needs, ["meta", "cli", "android", "desktop"]);
  assert.equal(publish.permissions.contents, "write");
  const desktopRunners = parsed.jobs.desktop.strategy.matrix.include.map((entry) => entry.runner);
  assert.ok(desktopRunners.some((runner) => runner.startsWith("macos")));
  assert.ok(desktopRunners.some((runner) => runner.startsWith("windows")));

  assert.equal(SWARM_PACKAGE_BASENAMES.length, 7);
  assert.equal(ARCHIVE_FILENAME, "paseo-swarm-cli-packs.tar.gz");
  assert.equal(CHECKSUMS_FILENAME, "SHA256SUMS.txt");
  assert.match(raw, /paseo-swarm-cli-packs\.tar\.gz/);
  assert.doesNotMatch(raw, /releases\/latest/);
  // The notes come from swarm-release-notes.mjs, and the CLI job runs that same install snippet.
  const cliSteps = parsed.jobs.cli.steps.map((step) => step.run ?? "").join("\n");
  assert.match(cliSteps, /swarm-release-notes\.mjs --install-only/);
  const publishSteps = publish.steps.map((step) => step.run ?? "").join("\n");
  assert.match(publishSteps, /swarm-release-notes\.mjs --repo/);
  assert.match(publishSteps, /releases\/assets\/\$id/);
});

test("release-swarm.yml checks out before downloading artifacts in every job", () => {
  // actions/checkout empties a workspace without .git, so a later checkout deletes the downloads.
  const parsed = loadYaml(readFileSync(workflowUrl, "utf8"));
  for (const [name, job] of Object.entries(parsed.jobs)) {
    const uses = job.steps.map((step) => step.uses ?? "");
    const lastCheckout = uses.findLastIndex((use) => use.startsWith("actions/checkout@"));
    const firstDownload = uses.findIndex((use) => use.startsWith("actions/download-artifact@"));
    if (firstDownload !== -1) {
      assert.ok(
        lastCheckout < firstDownload,
        `${name}: actions/checkout must come before actions/download-artifact`,
      );
    }
  }
  const publishUses = parsed.jobs.publish.steps.map((step) => step.uses ?? "");
  assert.ok(publishUses.some((use) => use.startsWith("actions/download-artifact@")));
});
