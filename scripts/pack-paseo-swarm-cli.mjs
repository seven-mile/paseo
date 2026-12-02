#!/usr/bin/env node
// Stage already-built @paseo-swarm/* packages, run npm pack --ignore-scripts on each,
// and bundle the seven .tgz packs into a single release tarball with SHA256SUMS.txt.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMainModule } from "./is-main-module.mjs";
import { stagePackages } from "./stage-paseo-swarm-packages.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const SWARM_PACKAGE_BASENAMES = [
  "highlight",
  "relay",
  "protocol",
  "client",
  "plugin",
  "server",
  "cli",
];
export const ARCHIVE_FILENAME = "paseo-swarm-cli-packs.tar.gz";
export const CHECKSUMS_FILENAME = "SHA256SUMS.txt";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const usage = [
  "Usage:",
  "  node scripts/pack-paseo-swarm-cli.mjs --resolve-meta [--event <name>] [--ref-name <ref>] [--version <semver>] [--tag <tag>] [--run-number <n>] [--github-output <file>]",
  "  node scripts/pack-paseo-swarm-cli.mjs --version <semver> --output <dir> [--source-sha <sha>] [--workflow-sha <sha>]",
].join("\n");

export function validateSwarmVersion(version) {
  const match = SEMVER_RE.exec(version ?? "");
  if (
    !match ||
    version.length > 256 ||
    match.slice(1, 4).some((part) => !Number.isSafeInteger(Number(part))) ||
    match[4]?.split(".").some((part) => /^\d+$/.test(part) && part.length > 1 && part[0] === "0")
  ) {
    throw new Error(
      `Invalid version "${version ?? ""}": must be exact semver without build metadata (e.g. 0.18.2-swarm.1)`,
    );
  }
}

function validateSwarmTag(tag) {
  if (!tag || !tag.startsWith("swarm-v") || /[\s\r\n]/.test(tag)) {
    throw new Error(`Invalid release tag "${tag ?? ""}": must start with "swarm-v"`);
  }
}

export function resolveSwarmReleaseMetadata({
  eventName,
  refName,
  inputVersion,
  inputTag,
  packageVersion,
  runNumber,
}) {
  if (eventName === "push") {
    const tag = (refName ?? "").trim();
    validateSwarmTag(tag);
    const version = tag.slice("swarm-v".length);
    validateSwarmVersion(version);
    return { version, tag };
  }

  const trimmedVersion = (inputVersion ?? "").trim();
  const trimmedTag = (inputTag ?? "").trim();

  let version;
  let tag;
  if (trimmedVersion) {
    version = trimmedVersion;
    tag = trimmedTag || `swarm-v${version}`;
  } else if (trimmedTag) {
    validateSwarmTag(trimmedTag);
    tag = trimmedTag;
    version = trimmedTag.slice("swarm-v".length);
  } else {
    const base = (packageVersion ?? "").trim();
    if (!base) {
      throw new Error("Unable to derive default version: packageVersion is empty");
    }
    const suffix = String(runNumber ?? "1").trim() || "1";
    version = `${base}-swarm.${suffix}`;
    tag = `swarm-v${version}`;
  }

  validateSwarmVersion(version);
  validateSwarmTag(tag);
  return { version, tag };
}

export async function packSwarmCli({ version, outputDir, sourceSha, workflowSha }) {
  validateSwarmVersion(version);
  if (!outputDir?.trim()) {
    throw new Error("--output is required");
  }

  const resolvedOutputDir = path.resolve(outputDir);
  const workDir = await mkdtemp(path.join(tmpdir(), "paseo-swarm-pack-"));
  const stageDir = path.join(workDir, "staged");
  const packsDir = path.join(workDir, "packs");

  try {
    await stagePackages({
      version,
      output: stageDir,
      sourceSha,
      workflowSha,
    });

    await mkdir(packsDir, { recursive: true });

    const tarballs = [];
    for (const basename of SWARM_PACKAGE_BASENAMES) {
      const packageDir = path.join(stageDir, basename);
      execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packsDir], {
        cwd: packageDir,
        stdio: ["ignore", "pipe", "inherit"],
      });
      const filename = `paseo-swarm-${basename}-${version}.tgz`;
      const stat = await lstat(path.join(packsDir, filename));
      if (!stat.isFile() || stat.size <= 0) {
        throw new Error(`Expected non-empty packed tarball: ${filename}`);
      }
      tarballs.push(filename);
    }

    await cp(
      path.join(stageDir, "staging-manifest.json"),
      path.join(packsDir, "staging-manifest.json"),
    );

    await mkdir(resolvedOutputDir, { recursive: true });
    const archivePath = path.join(resolvedOutputDir, ARCHIVE_FILENAME);
    const entries = [...tarballs, "staging-manifest.json"].sort();
    execFileSync("tar", ["-czf", archivePath, "-C", packsDir, ...entries], {
      stdio: "inherit",
    });

    const archiveBytes = await readFile(archivePath);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
    const checksumsPath = path.join(resolvedOutputDir, CHECKSUMS_FILENAME);
    await writeFile(checksumsPath, `${sha256}  ${ARCHIVE_FILENAME}\n`, "utf8");

    return {
      archivePath,
      checksumsPath,
      sha256,
      tarballs,
      version,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        "resolve-meta": { type: "boolean" },
        event: { type: "string" },
        "ref-name": { type: "string" },
        version: { type: "string" },
        tag: { type: "string" },
        "run-number": { type: "string" },
        "github-output": { type: "string" },
        output: { type: "string" },
        "source-sha": { type: "string" },
        "workflow-sha": { type: "string" },
        help: { type: "boolean" },
      },
    });

    if (values.help) {
      console.log(usage);
    } else if (values["resolve-meta"]) {
      const rootPkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
      const meta = resolveSwarmReleaseMetadata({
        eventName: values.event ?? process.env.GITHUB_EVENT_NAME ?? "workflow_dispatch",
        refName: values["ref-name"] ?? process.env.GITHUB_REF_NAME ?? "",
        inputVersion: values.version ?? process.env.INPUT_VERSION ?? "",
        inputTag: values.tag ?? process.env.INPUT_TAG ?? "",
        packageVersion: rootPkg.version,
        runNumber: values["run-number"] ?? process.env.GITHUB_RUN_NUMBER ?? "1",
      });
      const lines = `version=${meta.version}\ntag=${meta.tag}\n`;
      const outputFile = values["github-output"] ?? process.env.GITHUB_OUTPUT;
      if (outputFile) {
        await appendFile(outputFile, lines, "utf8");
      }
      process.stdout.write(lines);
    } else {
      const result = await packSwarmCli({
        version: values.version,
        outputDir: values.output,
        sourceSha: values["source-sha"],
        workflowSha:
          values["workflow-sha"] ?? process.env.GITHUB_WORKFLOW_SHA ?? process.env.GITHUB_SHA,
      });
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage);
    process.exitCode = 1;
  }
}
