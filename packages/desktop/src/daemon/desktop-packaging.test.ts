import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const requireFromTest = createRequire(import.meta.url);
const { load } = requireFromTest("js-yaml");
const { AppInfo } = requireFromTest("app-builder-lib/out/appInfo");
const { LinuxTargetHelper } = requireFromTest("app-builder-lib/out/targets/LinuxTargetHelper");
const AppImageTarget = requireFromTest(
  "app-builder-lib/out/targets/appimage/AppImageTarget",
).default;
const FpmTarget = requireFromTest("app-builder-lib/out/targets/FpmTarget").default;
const { installLinuxLauncher } = requireFromTest("../../scripts/linux-sandbox");

function parseBooleanEntitlementKeys(plistPath: string): string[] {
  const xml = readFileSync(plistPath, "utf8");
  const keys: string[] = [];
  const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  for (const match of xml.matchAll(pattern)) {
    if (match[2] === "true") {
      keys.push(match[1]!);
    }
  }
  return keys.sort();
}

function writeExecutable(filePath: string, contents: string): void {
  writeFileSync(filePath, contents, "utf8");
  chmodSync(filePath, 0o755);
}

function createFakeMacBundle(options: {
  includePluginHelper: boolean;
  includeGenericHelper?: boolean;
}): {
  root: string;
  shimPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "paseo-cli-shim-test-"));
  const appPath = join(root, "Paseo Swarm.app");
  const contentsPath = join(appPath, "Contents");
  const resourcesPath = join(contentsPath, "Resources");
  const shimPath = join(resourcesPath, "bin", "paseo");
  const mainPath = join(contentsPath, "MacOS", "Paseo Swarm");
  const genericHelperPath = join(
    contentsPath,
    "Frameworks",
    "Paseo Swarm Helper.app",
    "Contents",
    "MacOS",
    "Paseo Swarm Helper",
  );
  const pluginHelperPath = join(
    contentsPath,
    "Frameworks",
    "Paseo Swarm Helper (Plugin).app",
    "Contents",
    "MacOS",
    "Paseo Swarm Helper (Plugin)",
  );

  mkdirSync(dirname(shimPath), { recursive: true });
  mkdirSync(dirname(mainPath), { recursive: true });
  copyFileSync(join(packageRoot, "bin", "paseo"), shimPath);
  chmodSync(shimPath, 0o755);

  writeExecutable(mainPath, "#!/bin/sh\necho main-executable\n");

  if (options.includeGenericHelper) {
    mkdirSync(dirname(genericHelperPath), { recursive: true });
    writeExecutable(genericHelperPath, "#!/bin/sh\necho generic-helper-executable\n");
  }

  if (options.includePluginHelper) {
    mkdirSync(dirname(pluginHelperPath), { recursive: true });
    writeExecutable(
      pluginHelperPath,
      [
        "#!/bin/sh",
        'printf "plugin-helper env=%s/%s cli=%s\\n" "$ELECTRON_RUN_AS_NODE" "$PASEO_NODE_ENV" "$PASEO_CLI"',
        'printf "state=%s listen=%s\\n" "$PASEO_HOME" "$PASEO_LISTEN"',
        'printf "args=%s\\n" "$*"',
        "",
      ].join("\n"),
    );
  }

  return { root, shimPath };
}

describe("desktop packaging", () => {
  it.skipIf(process.platform === "win32")("installs the Swarm macOS bundle through Nix", () => {
    const root = mkdtempSync(join(tmpdir(), "swarm-nix-macos-"));
    try {
      const config = load(readFileSync(join(packageRoot, "electron-builder.yml"), "utf8"));
      const nix = readFileSync(join(packageRoot, "../../nix/desktop-package.nix"), "utf8");
      const install = nix.split("installPhase = ''")[1];
      const darwin = install.match(
        /lib\.optionalString stdenv\.hostPlatform\.isDarwin ''\n([\s\S]*?)\n    ''/,
      );
      expect(darwin).not.toBeNull();
      const executable = join(
        "Applications",
        `${config.productName}.app`,
        "Contents/MacOS",
        config.executableName,
      );
      const source = join(
        root,
        "packages/desktop/release/mac-arm64",
        executable.slice("Applications/".length),
      );
      mkdirSync(dirname(source), { recursive: true });
      writeExecutable(source, "#!/bin/sh\necho swarm-nix-launcher\n");
      const out = join(root, "result-desktop");
      mkdirSync(join(out, "bin"), { recursive: true });
      const result = spawnSync("sh", ["-eu", "-c", darwin![1]], {
        cwd: root,
        env: { ...process.env, out },
        encoding: "utf8",
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const launch = spawnSync(join(out, "bin/paseo-desktop"), [], { encoding: "utf8" });
      expect(launch.status).toBe(0);
      expect(launch.stdout).toBe("swarm-nix-launcher\n");
      const workflow = load(
        readFileSync(join(packageRoot, "../../.github/workflows/nix.yml"), "utf8"),
      );
      const verify = workflow.jobs["build-desktop-darwin"].steps.find(
        (step: { name?: string }) => step.name === "Verify macOS application bundle",
      ).run;
      expect(verify).toContain(`app="result-desktop/Applications/${config.productName}.app"`);
      expect(verify).toContain(`test -x "$app/Contents/MacOS/${config.executableName}"`);
      expect(verify).toContain(`= "${config.appId}"`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["deb", "rpm"])(
    "generates a valid %s package identifier for the Swarm product",
    async (target) => {
      const config = load(readFileSync(join(packageRoot, "electron-builder.yml"), "utf8"));
      const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
      const appInfo = new AppInfo({ config, metadata }, undefined, config.linux);
      const metadataOptions = await FpmTarget.prototype.computeFpmMetaInfoOptions.call({
        options: { ...config.linux, ...config[target] },
        packager: { appInfo, info: { metadata } },
      });
      expect(metadataOptions.name).toMatch(/^[a-z0-9][a-z0-9+.-]+$/);
      expect(metadataOptions.name).toBe("paseo-swarm");
    },
  );

  it("generates Linux desktop entries matching the Swarm executable and dock identity", async () => {
    const config = load(readFileSync(join(packageRoot, "electron-builder.yml"), "utf8"));
    const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    const appInfo = new AppInfo({ config, metadata }, undefined, config.linux);
    const packager = {
      config,
      appInfo,
      platformSpecificBuildOptions: config.linux,
      executableName: config.linux.executableName,
      fileAssociations: [],
      info: { metadata },
    };
    const helper = new LinuxTargetHelper(packager);
    const entry = await helper.computeDesktopEntry(config.linux);
    expect(metadata.desktopName).toBe(`${appInfo.productFilename}.desktop`);
    expect(entry).toContain(`Exec="/opt/${config.productName}/${packager.executableName}" %U`);
    expect(entry).toContain(`StartupWMClass=${config.productName}`);
    const appImage = new AppImageTarget("appImage", packager, helper, "unused");
    expect(await appImage.desktopEntry.value).toContain(
      `Exec=AppRun --class="${config.productName}" %U`,
    );
  });

  it("wraps the executable selected by the Linux builder configuration", () => {
    const config = load(readFileSync(join(packageRoot, "electron-builder.yml"), "utf8"));
    const executableName = config.linux.executableName ?? config.executableName;
    const root = mkdtempSync(join(tmpdir(), "paseo-linux-packaging-"));
    try {
      writeFileSync(join(root, executableName), "electron executable");
      installLinuxLauncher(root);
      expect(readFileSync(join(root, `${executableName}.bin`), "utf8")).toBe("electron executable");
      expect(readFileSync(join(root, executableName), "utf8")).toBe(
        readFileSync(join(packageRoot, "scripts", "linux-sandbox", "launcher.sh"), "utf8"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("uses an Electron runtime whose Squirrel handoff explicitly wakes ShipIt", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    const electronVersion = pkg.devDependencies?.electron ?? "0.0.0";
    const electronMajor = Number(electronVersion.split(".")[0]);

    expect(electronMajor).toBeGreaterThanOrEqual(44);
  });

  it("requires macOS 13 or newer in the packaged application", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain('minimumSystemVersion: "13.0.0"');
  });

  it("unpacks server zsh shell integration files for external shells", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain(
      "node_modules/@getpaseo/server/dist/server/terminal/shell-integration/**/*",
    );
    expect(config).not.toContain(
      "node_modules/@getpaseo/server/dist/src/terminal/shell-integration/**/*",
    );
  });

  it("excludes package debug/source files from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!**/*.map");
    expect(config).toContain("!node_modules/@getpaseo/*/src/**");
    expect(config).toContain("!node_modules/@getpaseo/**/*.test.*");
    expect(config).toContain("!node_modules/@getpaseo/**/*.spec.*");
  });

  it("excludes the bundled daemon web UI from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!node_modules/@getpaseo/server/dist/server/web-ui/**");
  });

  it("uses the server skill catalog without a duplicate desktop resource", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    const serverPackage = readFileSync(join(packageRoot, "..", "server", "package.json"), "utf8");
    const runtimeTrace = readFileSync(
      join(packageRoot, "..", "..", "scripts", "trace-daemon.mjs"),
      "utf8",
    );

    expect(config).not.toContain("from: ../../skills");
    expect(serverPackage).toContain("fs.rmSync('dist/server/skills',{recursive:true,force:true})");
    expect(serverPackage).toContain("fs.cpSync('../../skills','dist/server/skills'");
    expect(runtimeTrace).toContain('"packages/server/dist/server/skills/**"');
  });

  it("leaves official Paseo agent links with the official app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("protocols: []");
    expect(config).not.toContain("- paseo");
  });

  // electron-builder packs production dependencies declared in package.json into
  // app.asar. Runtime code in runtime-paths.ts and bin/paseo dynamically resolves
  // these workspace packages by string, so static analysis (TypeScript, Knip) cannot
  // see the link. If a runtime-required workspace dep is dropped from
  // dependencies, the build still succeeds but ships a broken bundle. This
  // assertion is the safety net.
  it("declares all workspace packages required at runtime", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const deps = pkg.dependencies ?? {};

    for (const required of ["@getpaseo/cli", "@getpaseo/server"]) {
      expect(deps[required], `${required} must be declared in dependencies`).toBe("*");
    }
  });

  it("launches the packaged macOS CLI through Helper (Plugin) instead of the main app or generic Helper", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: true,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8" });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`plugin-helper env=1/production cli=${bundle.shimPath}`);
      expect(result.stdout).toContain("node-entrypoint-runner.js");
      expect(result.stdout).toContain("node-script");
      expect(result.stdout).toContain("@getpaseo/cli/dist/index.js");
      expect(result.stdout).toContain("--version");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("keeps the public paseo-swarm link on the bundled shim and isolated daemon", () => {
    if (process.platform === "win32") return;
    const bundle = createFakeMacBundle({ includePluginHelper: true });
    try {
      const command = join(bundle.root, "paseo-swarm");
      symlinkSync(bundle.shimPath, command);
      const state = join(bundle.root, "swarm-state");
      const result = spawnSync(command, ["--version"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PASEO_HOME: state,
          PASEO_LISTEN: "127.0.0.1:16769",
        },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`cli=${bundle.shimPath}`);
      expect(result.stdout).toContain(`state=${state} listen=127.0.0.1:16769`);
      expect(result.stdout).toContain("@getpaseo/cli/dist/index.js");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it.each(["paseo-swarm", "paseo-swarm.bin"])(
    "runs the Linux CLI shim through %s",
    (executable) => {
      if (process.platform === "win32") return;
      const root = mkdtempSync(join(tmpdir(), "swarm-linux-cli-"));
      try {
        const bin = join(root, "resources", "bin");
        mkdirSync(bin, { recursive: true });
        const shim = join(bin, "paseo");
        copyFileSync(join(packageRoot, "bin", "paseo"), shim);
        chmodSync(shim, 0o755);
        writeExecutable(
          join(root, executable),
          '#!/bin/sh\nprintf "state=%s listen=%s" "$PASEO_HOME" "$PASEO_LISTEN"\n',
        );
        const result = spawnSync(shim, ["--version"], {
          encoding: "utf8",
          env: { ...process.env, PASEO_HOME: root, PASEO_LISTEN: "127.0.0.1:16769" },
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`state=${root} listen=127.0.0.1:16769`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("uses Swarm CLI defaults when the existing env variables are unset", () => {
    if (process.platform === "win32") return;
    const bundle = createFakeMacBundle({ includePluginHelper: true });
    try {
      const env = { ...process.env, HOME: bundle.root };
      delete env.PASEO_HOME;
      delete env.PASEO_LISTEN;
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8", env });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `state=${join(bundle.root, ".paseo-swarm")} listen=127.0.0.1:6769`,
      );
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("uses the builder executable name in the Windows CLI shim", () => {
    const config = load(readFileSync(join(packageRoot, "electron-builder.yml"), "utf8"));
    const executableName = config.win.executableName ?? config.executableName;
    const shim = readFileSync(join(packageRoot, "bin", "paseo.cmd"), "utf8");
    expect(shim).toContain(`\\..\\${executableName}.exe`);
  });

  it("fails packaged macOS CLI startup when Helper (Plugin) is missing", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: false,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Bundled Paseo Helper (Plugin) executable not found");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  // Swarm fork: local builds are ad-hoc signed, so every bundle disables library validation.
  it("disables macOS library validation for ad-hoc builds and keeps Plugin Helper entitlements scoped", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    expect(config).toContain("hardenedRuntime: true");
    expect(config).toContain("sign: ./scripts/mac-sign.js");
    expect(config).toContain("entitlements: build/entitlements.mac.plist");
    expect(config).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");

    const appEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plist"),
    );
    const inheritEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.inherit.plist"),
    );
    const pluginEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plugin.plist"),
    );

    expect(appEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.disable-library-validation",
      "com.apple.security.device.audio-input",
    ]);
    expect(appEntitlements).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");

    expect(inheritEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.disable-library-validation",
    ]);
    expect(inheritEntitlements).not.toContain("com.apple.security.device.audio-input");

    expect(pluginEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
    ]);
    for (const key of pluginEntitlements) {
      expect(key).not.toMatch(/^com\.apple\.security\.(device|personal-information|automation)\./);
    }
  });

  it("overrides only Helper (Plugin) entitlements through the mac.sign entry point while preserving electron-builder defaults", async () => {
    interface MacSignOptions {
      app: string;
      platform: string;
      optionsForFile?: (filePath: string) => Record<string, unknown>;
    }

    const macSign = requireFromTest(join(packageRoot, "scripts", "mac-sign.js")) as {
      default: (opts: MacSignOptions) => Promise<void>;
      sign: (opts: MacSignOptions) => Promise<void>;
      PLUGIN_HELPER_ENTITLEMENTS_PATH: string;
      createMacSigner: (deps?: {
        signAsync?: (opts: MacSignOptions) => Promise<void>;
        sleep?: (ms: number) => Promise<void>;
        maxAttempts?: number;
        baseDelayMs?: number;
      }) => (opts: MacSignOptions) => Promise<void>;
    };

    expect(macSign.default).toBe(macSign.sign);

    const appPath = "/tmp/release/mac-arm64/Paseo.app";
    const appPlist = join(packageRoot, "build", "entitlements.mac.plist");
    const inheritPlist = join(packageRoot, "build", "entitlements.mac.inherit.plist");
    const loginHelperPlist = join(packageRoot, "build", "entitlements.mac.login.plist");

    const received: MacSignOptions[] = [];
    const sleeps: number[] = [];
    const signMacApp = macSign.createMacSigner({
      signAsync: async (opts) => {
        received.push(opts);
        if (received.length < 3) {
          throw new Error("The timestamp service is not available.");
        }
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      maxAttempts: 4,
      baseDelayMs: 100,
    });

    await signMacApp({
      app: appPath,
      platform: "darwin",
      optionsForFile: (filePath) => {
        let entitlements = inheritPlist;
        if (filePath === appPath) {
          entitlements = appPlist;
        } else if (filePath.includes("Library/LoginItems")) {
          entitlements = loginHelperPlist;
        }
        return {
          entitlements,
          hardenedRuntime: true,
          timestamp: "http://timestamp.apple.com/ts01",
          additionalArguments: ["--strict"],
        };
      },
    });

    expect(received).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);

    const forwarded = received[0]!;
    const forFile = (relativePath: string) =>
      forwarded.optionsForFile!(relativePath ? posix.join(appPath, relativePath) : appPath);

    expect(forFile("")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: appPlist,
    });

    expect(forFile("Contents/Frameworks/Paseo Helper (Plugin).app")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH,
    });
    expect(
      forFile("Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)")
        .entitlements,
    ).toBe(macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH);

    for (const libraryValidatedPath of [
      "Contents/Frameworks/Paseo Helper.app",
      "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
      "Contents/Frameworks/Paseo Helper (GPU).app",
      "Contents/Frameworks/Paseo Helper (GPU).app/Contents/MacOS/Paseo Helper (GPU)",
      "Contents/Frameworks/Paseo Helper (Renderer).app",
      "Contents/Frameworks/Paseo Helper (Renderer).app/Contents/MacOS/Paseo Helper (Renderer)",
      "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
      "Contents/Resources/app.asar.unpacked/Paseo Helper (Plugin).app/Contents/MacOS/fake",
    ]) {
      expect(forFile(libraryValidatedPath).entitlements, libraryValidatedPath).toBe(inheritPlist);
    }

    expect(forFile("Contents/Library/LoginItems/Paseo Login Helper.app").entitlements).toBe(
      loginHelperPlist,
    );

    const masReceived: MacSignOptions[] = [];
    const masOpts: MacSignOptions = { app: appPath, platform: "mas" };
    await macSign.createMacSigner({
      signAsync: async (opts) => {
        masReceived.push(opts);
      },
    })(masOpts);
    expect(masReceived).toEqual([masOpts]);
  });

  it("verifies signed macOS entitlements and live ad-hoc addon dlopen behavior in packaged smoke", () => {
    const smoke = requireFromTest(join(packageRoot, "e2e", "packaged-app-smoke.js")) as {
      getMacHelperBundlePath: (appPath: string, suffix?: string) => string;
      getMacHelperExecutablePath: (appPath: string, suffix?: string) => string;
      assertDarwinSigningAndLibraryValidation: (
        appPath: string,
        deps?: {
          platform?: NodeJS.Platform;
          arch?: string;
          log?: (message: string) => void;
          spawnSync?: (
            command: string,
            args: string[],
            options?: Record<string, unknown>,
          ) => { status: number | null; stdout: string; stderr: string };
        },
      ) => void;
    };

    const root = mkdtempSync(join(tmpdir(), "paseo-darwin-smoke-test-"));
    try {
      const appPath = join(root, "Paseo.app");
      const helperBundle = (suffix: string) => smoke.getMacHelperBundlePath(appPath, suffix);
      const pluginHelperExe = smoke.getMacHelperExecutablePath(appPath, " (Plugin)");
      const bundledAddon = join(
        appPath,
        "Contents",
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@getpaseo",
        "server",
        "node_modules",
        "node-pty",
        "prebuilds",
        "darwin-arm64",
        "pty.node",
      );
      mkdirSync(dirname(pluginHelperExe), { recursive: true });
      mkdirSync(dirname(bundledAddon), { recursive: true });
      writeExecutable(pluginHelperExe, "#!/bin/sh\n");
      writeFileSync(bundledAddon, "fake-mach-o");

      const entitlementsByPath = new Map<string, string>([
        [appPath, readFileSync(join(packageRoot, "build", "entitlements.mac.plist"), "utf8")],
        [
          helperBundle(""),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          helperBundle(" (GPU)"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          helperBundle(" (Renderer)"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          helperBundle(" (Plugin)"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
        ],
      ]);

      const invocations: Array<{ command: string; args: string[] }> = [];
      const createFakeSpawn = (overrides?: {
        missingRuntimeFlagFor?: string;
        entitlementsOverride?: Map<string, string>;
      }) => {
        const map = overrides?.entitlementsOverride ?? entitlementsByPath;
        return (command: string, args: string[]) => {
          invocations.push({ command, args });
          if (command === "codesign") {
            if (args[0] === "-d" && args[1] === "-v") {
              const flags =
                overrides?.missingRuntimeFlagFor === args[2]
                  ? "flags=0x0(none)"
                  : "flags=0x10000(runtime)";
              return { status: 0, stdout: "", stderr: `CodeDirectory v=20500 size=100 ${flags}\n` };
            }
            if (args[0] === "-d" && args[1] === "--entitlements") {
              return { status: 0, stdout: map.get(args[3]!) ?? "", stderr: "" };
            }
            if (args[0] === "--force") {
              return { status: 0, stdout: "", stderr: "" };
            }
          }
          if (command === pluginHelperExe) {
            return { status: 0, stdout: "fork,open,process,resize\n", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: `Unexpected command: ${command}` };
        };
      };

      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: () => {},
        spawnSync: createFakeSpawn(),
      });

      expect(
        invocations.some((call) => call.command === "codesign" && call.args[0] === "--force"),
      ).toBe(true);
      expect(invocations.some((call) => call.command === pluginHelperExe)).toBe(true);
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            missingRuntimeFlagFor: helperBundle(""),
          }),
        }),
      ).toThrow(/Expected Hardened Runtime flag on .* Helper\.app/);

      const badEntitlements = new Map(entitlementsByPath);
      badEntitlements.set(
        appPath,
        readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
      );
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({ entitlementsOverride: badEntitlements }),
        }),
      ).toThrow(/Unexpected macOS entitlements on [^(]*\.app \(/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("installs the Linux helper as root-owned 4755 regardless of root's namespace access", () => {
  const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
  expect(config).toContain("afterInstall: scripts/linux-sandbox/after-install.tpl");
  const installer = readFileSync(
    join(packageRoot, "scripts/linux-sandbox/after-install.tpl"),
    "utf8",
  );
  expect(installer).not.toContain("unshare");
  expect(installer).toContain("chown root:root '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).toContain("chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).not.toContain("chmod 0755");
});
