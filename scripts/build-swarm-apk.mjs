#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP_DIR = path.join(REPO_ROOT, "packages", "app");

export const ARCHITECTURES = {
  arm64: "arm64-v8a",
  universal: "armeabi-v7a,arm64-v8a,x86,x86_64",
};

export function parseArgs(argv) {
  const options = {
    arch: "arm64",
    outDir: path.join(REPO_ROOT, "artifacts", "swarm-android"),
    version: undefined,
    skipPrebuild: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--arch") {
      options.arch = argv[++i];
    } else if (arg === "--out-dir") {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === "--version") {
      options.version = argv[++i];
    } else if (arg === "--skip-prebuild") {
      options.skipPrebuild = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!["arm64", "universal", "both"].includes(options.arch)) {
    throw new Error(`Invalid --arch "${options.arch}". Expected arm64, universal, or both.`);
  }
  return options;
}

export function resolveTargets(archOption) {
  return archOption === "both" ? ["arm64", "universal"] : [archOption];
}

export function configureReleaseSigningGradle(gradleSource, signing) {
  if (!signing) return gradleSource;
  if (gradleSource.includes("signingConfigs.swarmRelease")) {
    return gradleSource;
  }

  const escapeGroovy = (value) => value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const releaseSigningBlock = [
    "        swarmRelease {",
    `            storeFile file('${escapeGroovy(signing.keystorePath)}')`,
    `            storePassword '${escapeGroovy(signing.keystorePassword)}'`,
    `            keyAlias '${escapeGroovy(signing.keyAlias)}'`,
    `            keyPassword '${escapeGroovy(signing.keyPassword)}'`,
    "        }",
  ].join("\n");

  const signingAnchor = "    signingConfigs {";
  if (!gradleSource.includes(signingAnchor)) {
    throw new Error("Could not locate signingConfigs block in android/app/build.gradle");
  }
  let updated = gradleSource.replace(signingAnchor, `${signingAnchor}\n${releaseSigningBlock}`);

  const releaseBlockPattern = /(release\s*\{[\s\S]*?signingConfig\s+)signingConfigs\.debug/;
  if (!releaseBlockPattern.test(updated)) {
    throw new Error("Could not locate release signingConfig entry in android/app/build.gradle");
  }
  updated = updated.replace(releaseBlockPattern, "$1signingConfigs.swarmRelease");
  return updated;
}

export function resolveSigningFromEnv(env = process.env) {
  const keystorePath = env.SWARM_ANDROID_KEYSTORE_PATH?.trim();
  if (!keystorePath) return null;
  const keystorePassword = env.SWARM_ANDROID_KEYSTORE_PASSWORD ?? "";
  const keyAlias = env.SWARM_ANDROID_KEY_ALIAS?.trim() ?? "";
  const keyPassword = env.SWARM_ANDROID_KEY_PASSWORD ?? keystorePassword;
  if (!keystorePassword || !keyAlias) {
    throw new Error(
      "SWARM_ANDROID_KEYSTORE_PATH is set, but SWARM_ANDROID_KEYSTORE_PASSWORD or SWARM_ANDROID_KEY_ALIAS is missing.",
    );
  }
  return {
    keystorePath: path.resolve(keystorePath),
    keystorePassword,
    keyAlias,
    keyPassword,
  };
}

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const appPkg = JSON.parse(readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
  const versionLabel = options.version || appPkg.version;
  const signing = resolveSigningFromEnv(process.env);
  const env = {
    ...process.env,
    APP_VARIANT: "swarm",
  };

  run("npm", ["run", "build:app-deps"], REPO_ROOT, env);

  if (!options.skipPrebuild) {
    run(
      "npx",
      ["expo", "prebuild", "--platform", "android", "--clean", "--non-interactive"],
      APP_DIR,
      env,
    );
  }

  const appBuildGradle = path.join(APP_DIR, "android", "app", "build.gradle");
  if (signing) {
    if (!existsSync(signing.keystorePath)) {
      throw new Error(`Keystore not found: ${signing.keystorePath}`);
    }
    const original = readFileSync(appBuildGradle, "utf8");
    writeFileSync(appBuildGradle, configureReleaseSigningGradle(original, signing));
    console.log(`Configured release signing using keystore alias "${signing.keyAlias}".`);
  } else {
    console.log(
      "No SWARM_ANDROID_KEYSTORE_PATH provided; building APK with default Gradle signing config.",
    );
  }

  mkdirSync(options.outDir, { recursive: true });
  const checksumLines = [];

  for (const target of resolveTargets(options.arch)) {
    const reactNativeArchitectures = ARCHITECTURES[target];
    rmSync(path.join(APP_DIR, "android", "app", "build", "generated", "assets"), {
      recursive: true,
      force: true,
    });
    run(
      "./gradlew",
      [
        "assembleRelease",
        "--no-daemon",
        "--max-workers=2",
        "-Dorg.gradle.parallel=false",
        `-PreactNativeArchitectures=${reactNativeArchitectures}`,
      ],
      path.join(APP_DIR, "android"),
      env,
    );

    const builtApk = path.join(
      APP_DIR,
      "android",
      "app",
      "build",
      "outputs",
      "apk",
      "release",
      "app-release.apk",
    );
    const assetName = `paseo-swarm-${versionLabel}-android-${target}.apk`;
    const destPath = path.join(options.outDir, assetName);
    copyFileSync(builtApk, destPath);
    checksumLines.push(`${sha256File(destPath)}  ${assetName}`);
    console.log(`Built Swarm Android APK: ${destPath}`);
  }

  const checksumsPath = path.join(options.outDir, "SHA256SUMS-android.txt");
  writeFileSync(checksumsPath, `${checksumLines.join("\n")}\n`);
  console.log(`Wrote checksums: ${checksumsPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
