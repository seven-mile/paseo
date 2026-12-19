#!/usr/bin/env node
// Render the Paseo Swarm GitHub Release notes, including the CLI install snippet.
// release-swarm.yml runs the same snippet against the built archive before publishing.
import { readdirSync } from "node:fs";
import { parseArgs } from "node:util";

import { isMainModule } from "./is-main-module.mjs";
import {
  ARCHIVE_FILENAME,
  SWARM_PACKAGE_BASENAMES,
  validateSwarmVersion,
} from "./pack-paseo-swarm-cli.mjs";

export function releaseAssetUrl(repo, tag, filename) {
  return `https://github.com/${repo}/releases/download/${tag}/${filename}`;
}

// Name every pack exactly: a glob after a quoted `name@file:` prefix never expands, because its
// directory part is the literal spec, so npm would receive the `*` and fail with ENOENT.
export function renderInstallSnippet({ version, archiveUrl }) {
  validateSwarmVersion(version);
  const packs = SWARM_PACKAGE_BASENAMES.map((basename) => {
    const file = `"$tmp/paseo-swarm-${basename}-${version}.tgz"`;
    return basename === "cli"
      ? file
      : `"@getpaseo/${basename}@file:$tmp/paseo-swarm-${basename}-${version}.tgz"`;
  });
  return [
    'tmp="$(mktemp -d)"',
    `curl -fsSL "${archiveUrl}" | tar -xz -C "$tmp"`,
    `npm install -g \\\n${packs.map((pack) => `  ${pack}`).join(" \\\n")}`,
    'rm -rf "$tmp"',
  ].join("\n");
}

function codeList(files) {
  return files.map((file) => `\`${file}\``).join(", ") || "none";
}

export function renderReleaseNotes({ repo, tag, version, sha, assets }) {
  const ofType = (ext) => assets.filter((file) => file.endsWith(ext)).sort();
  const archiveUrl = releaseAssetUrl(repo, tag, ARCHIVE_FILENAME);
  return `Paseo Swarm \`${version}\`, built from \`${sha}\`. Every asset below comes from this commit; verify downloads against \`SHA256SUMS.txt\`.

| Platform | Assets |
| --- | --- |
| macOS | ${codeList(ofType(".dmg"))} (ad-hoc signed: right-click > Open on first launch) |
| Windows | ${codeList(ofType(".exe"))} |
| Android | ${codeList(ofType(".apk"))} (\`local.sevenmile.paseo.swarm\`, installs next to upstream Paseo) |
| CLI | \`${ARCHIVE_FILENAME}\` (\`@paseo-swarm/*\` packages, headless server without the bundled Web UI) |

### Install the CLI

\`\`\`bash
${renderInstallSnippet({ version, archiveUrl })}
\`\`\`

To keep it apart from an existing global \`@getpaseo/cli\`, pass \`--prefix ~/.local/paseo-swarm\` to \`npm install -g\` and add \`~/.local/paseo-swarm/bin\` to \`PATH\`.
`;
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      "archive-url": { type: "string" },
      "install-only": { type: "boolean" },
      repo: { type: "string" },
      tag: { type: "string" },
      sha: { type: "string" },
      "assets-dir": { type: "string" },
    },
  });
  if (values["install-only"]) {
    process.stdout.write(
      `${renderInstallSnippet({ version: values.version, archiveUrl: values["archive-url"] })}\n`,
    );
  } else {
    for (const key of ["version", "repo", "tag", "sha", "assets-dir"]) {
      if (!values[key]) throw new Error(`--${key} is required`);
    }
    process.stdout.write(
      renderReleaseNotes({
        repo: values.repo,
        tag: values.tag,
        version: values.version,
        sha: values.sha,
        assets: readdirSync(values["assets-dir"]),
      }),
    );
  }
}
