import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { ARCHIVE_FILENAME, SWARM_PACKAGE_BASENAMES } from "./pack-paseo-swarm-cli.mjs";
import { renderInstallSnippet, renderReleaseNotes } from "./swarm-release-notes.mjs";

const version = "0.22.0-swarm.1";

test("install snippet names every pack exactly, with no wildcard", () => {
  const snippet = renderInstallSnippet({ version, archiveUrl: "https://example.test/a.tar.gz" });
  assert.doesNotMatch(snippet, /\*/);
  for (const basename of SWARM_PACKAGE_BASENAMES) {
    assert.match(
      snippet,
      new RegExp(`paseo-swarm-${basename}-${version.replace(/\./g, "\\.")}\\.tgz`),
    );
  }
});

test("release notes link this tag's archive and list the published assets", () => {
  const notes = renderReleaseNotes({
    repo: "owner/repo",
    tag: `swarm-v${version}`,
    version,
    sha: "abc123",
    assets: [
      `Paseo-Swarm-${version}-x64.dmg`,
      `Paseo-Swarm-${version}-arm64.dmg`,
      "x.exe",
      "a.apk",
    ],
  });
  assert.match(
    notes,
    new RegExp(`releases/download/swarm-v${version.replace(/\./g, "\\.")}/${ARCHIVE_FILENAME}`),
  );
  assert.doesNotMatch(notes, /releases\/latest/);
  assert.match(
    notes,
    new RegExp(`\`Paseo-Swarm-${version}-arm64.dmg\`, \`Paseo-Swarm-${version}-x64.dmg\``),
  );
});

test("the generated install snippet installs a seven-pack archive with bash and npm", () => {
  const work = mkdtempSync(path.join(tmpdir(), "swarm-install-snippet-"));
  try {
    // Seven dependency-free packs named like the real ones; the CLI pack provides the bin.
    const packs = path.join(work, "packs");
    mkdirSync(packs);
    for (const basename of SWARM_PACKAGE_BASENAMES) {
      const src = path.join(work, "src", basename);
      mkdirSync(path.join(src, "bin"), { recursive: true });
      const manifest = { name: `@paseo-swarm/${basename}`, version };
      if (basename === "cli") {
        manifest.bin = { "paseo-swarm": "bin/paseo" };
        writeFileSync(path.join(src, "bin", "paseo"), "#!/usr/bin/env node\nconsole.log('ok')\n", {
          mode: 0o755,
        });
      }
      writeFileSync(path.join(src, "package.json"), JSON.stringify(manifest));
      execFileSync("npm", ["pack", "--pack-destination", packs, "--silent"], { cwd: src });
    }
    // npm pack names scoped packages paseo-swarm-<name>-<version>.tgz, matching the real archive.
    const archive = path.join(work, ARCHIVE_FILENAME);
    execFileSync("tar", ["-czf", archive, "-C", packs, "."]);

    const prefix = path.join(work, "prefix");
    const snippet = renderInstallSnippet({ version, archiveUrl: pathToFileURL(archive).href });
    execFileSync("bash", ["-euo", "pipefail", "-c", snippet], {
      env: {
        ...process.env,
        NPM_CONFIG_PREFIX: prefix,
        NPM_CONFIG_IGNORE_SCRIPTS: "true",
        NPM_CONFIG_OFFLINE: "true",
        NPM_CONFIG_AUDIT: "false",
        NPM_CONFIG_FUND: "false",
      },
      stdio: "pipe",
    });
    assert.ok(existsSync(path.join(prefix, "bin", "paseo-swarm")));
    for (const basename of SWARM_PACKAGE_BASENAMES.filter((name) => name !== "cli")) {
      assert.ok(existsSync(path.join(prefix, "lib", "node_modules", "@getpaseo", basename)));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
