import assert from "node:assert/strict";
import test from "node:test";

import {
  configureReleaseSigningGradle,
  parseArgs,
  resolveSigningFromEnv,
  resolveTargets,
} from "./build-swarm-apk.mjs";

test("parseArgs defaults to arm64 and validates --arch", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.arch, "arm64");
  assert.deepEqual(resolveTargets(defaults.arch), ["arm64"]);

  const both = parseArgs(["--arch", "both", "--version", "0.18.2-swarm.1"]);
  assert.deepEqual(resolveTargets(both.arch), ["arm64", "universal"]);
  assert.equal(both.version, "0.18.2-swarm.1");

  assert.throws(() => parseArgs(["--arch", "mips"]), /Invalid --arch/);
});

test("resolveSigningFromEnv returns null when unset and validates required fields", () => {
  assert.equal(resolveSigningFromEnv({}), null);
  assert.throws(
    () => resolveSigningFromEnv({ SWARM_ANDROID_KEYSTORE_PATH: "/tmp/test.jks" }),
    /SWARM_ANDROID_KEYSTORE_PASSWORD/,
  );
  const signing = resolveSigningFromEnv({
    SWARM_ANDROID_KEYSTORE_PATH: "/tmp/test.jks",
    SWARM_ANDROID_KEYSTORE_PASSWORD: "secret",
    SWARM_ANDROID_KEY_ALIAS: "swarm",
  });
  assert.equal(signing.keyAlias, "swarm");
  assert.equal(signing.keyPassword, "secret");
});

test("configureReleaseSigningGradle injects swarmRelease signing config idempotently", () => {
  const sample = `
android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.debug
            minifyEnabled false
        }
    }
}
`;
  const signing = {
    keystorePath: "/tmp/swarm.keystore",
    keystorePassword: "pw'1",
    keyAlias: "swarm",
    keyPassword: "pw'2",
  };
  const updated = configureReleaseSigningGradle(sample, signing);
  assert.match(updated, /swarmRelease \{/);
  assert.match(updated, /storePassword 'pw\\'1'/);
  assert.match(updated, /signingConfig signingConfigs\.swarmRelease/);
  assert.equal(configureReleaseSigningGradle(updated, signing), updated);
});
