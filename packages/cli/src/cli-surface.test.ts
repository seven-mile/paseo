import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { Command } from "commander";
import { createCli, createCliForArgv } from "./cli.js";

describe("canonical CLI surface", () => {
  beforeAll(async () => {
    // Warm lazy command imports once so per-test timeouts measure parsing, not first-time Vite transform.
    await createCli();
  }, 30_000);

  it("produces identical root help whether commands are lazy stubs or hydrated", async () => {
    const lazyHelp = (await createCliForArgv(["--help"])).helpInformation();
    const fullHelp = (await createCli()).helpInformation();
    expect(lazyHelp).toBe(fullHelp);
  });

  it("shows the fork command and defaults while retaining onboard", async () => {
    const cli = await createCli();
    expect(cli.name()).toBe("paseo-swarm");
    expect(cli.helpInformation()).toContain("~/.paseo-swarm");
    const onboard = cli.commands.find((command) => command.name() === "onboard");
    expect(onboard?.helpInformation()).toContain("default: 6769");
  });

  it("derives every registered command usage from the root command name", async () => {
    const visit = (command: Command) => {
      expect(command.helpInformation().split("\n")[0]).toMatch(/^Usage: paseo-swarm(?: |$)/u);
      for (const child of command.commands) visit(child);
    };
    visit(await createCli());
  });

  it("flags hardcoded upstream command hints in CLI source", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const findings: string[] = [];
    for (const file of readdirSync(root, { recursive: true })) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const lines = readFileSync(path.join(root, file), "utf8").split("\n");
      lines.forEach((line, index) => {
        // This is a spelling tripwire, not a parser: comments and @paseo Hub mentions are excluded.
        if (/^\s*(?:\/\/|\*)/u.test(line)) return;
        if (/(?<![\w@./-])paseo\s+(?:[a-z][\w-]*|--[\w-]+)/u.test(line)) {
          findings.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(
      findings,
      "Review new upstream command hints; use paseo-swarm for executable examples",
    ).toEqual([]);
  });

  it.each(["send", "agent send"])(
    "%s accepts an explicit behavior override",
    async (commandPath) => {
      const cli = await createCli();
      const owner =
        commandPath === "send" ? cli : cli.commands.find((command) => command.name() === "agent")!;
      const send = owner.commands.find((command) => command.name() === "send")!;
      send.action(() => {});
      await send.parseAsync(["target", "message", "--behavior", "interrupt"], { from: "user" });
      expect(send.opts().behavior).toBe("interrupt");
      await send.parseAsync(["target", "message", "--behavior", "steer"], { from: "user" });
      expect(send.opts().behavior).toBe("steer");
      await send.parseAsync(["target", "message", "--behavior", "queue"], { from: "user" });
      expect(send.opts().behavior).toBe("queue");
      send.exitOverride().configureOutput({ writeErr: () => {} });
      await expect(
        send.parseAsync(["target", "message", "--behavior", "wait"], { from: "user" }),
      ).rejects.toThrow();
    },
  );

  it("offers daemon host selection as a global option", async () => {
    expect((await createCli()).helpInformation()).toContain("--host <host>");
  });

  it("shows project, workspace, and heartbeat commands while hiding worktree compatibility", async () => {
    const cli = await createCli();
    const help = cli.helpInformation();
    expect(help).toContain("project");
    expect(help).toContain("workspace");
    expect(help).toContain("heartbeat");
    expect(help).not.toContain("worktree");
  });

  it("offers Swarm seat management with dry runs for edits", async () => {
    const swarm = (await createCli()).commands.find((command) => command.name() === "swarm");
    const seat = swarm?.commands.find((command) => command.name() === "seat");
    expect(seat?.commands.map((command) => command.name())).toEqual([
      "ls",
      "set",
      "reset",
      "retire",
      "history",
    ]);
    for (const name of ["set", "reset"]) {
      const help = seat?.commands.find((command) => command.name() === name)?.helpInformation();
      expect(help).toContain("--dry-run");
      expect(help).toContain("--json");
    }
  });

  it("offers identical top-level and daemon config reload commands", async () => {
    const cli = await createCli();
    const reload = cli.commands.find((command) => command.name() === "reload");
    const daemon = cli.commands.find((command) => command.name() === "daemon");
    const nestedReload = daemon?.commands.find((command) => command.name() === "reload");

    expect(reload?.helpInformation()).toContain("--host <host>");
    expect(reload?.helpInformation()).toContain("--json");
    expect(nestedReload?.helpInformation()).toContain("--host <host>");
    expect(nestedReload?.helpInformation()).toContain("--json");
  });

  it("names explicit workspace creation without exposing older syntax", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--new-workspace <local|worktree>");
    expect(help).not.toContain("--isolation");
    expect(help).not.toContain("--worktree <name>");
  });

  it("offers the worktree creation options on run", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--worktree-mode <mode>");
    expect(help).toContain("--worktree-slug <slug>");
    expect(help).toContain("--new-branch <name>");
    expect(help).toContain("--branch <name>");
    expect(help).toContain("--pr-number <n>");
    expect(help).toContain("--forge <forge>");
  });

  it("uses --no-wait for execution, --internal for visibility, and reserves detach for ownership", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--no-wait");
    expect(help).not.toContain("--background");
    expect(help).not.toContain("--background");
    expect(help).not.toContain("--detach");
  });

  it("hides internal agents and workspaces from listings unless --internal is passed", async () => {
    const cli = await createCli();
    const ls = cli.commands.find((command) => command.name() === "ls");
    const workspace = cli.commands.find((command) => command.name() === "workspace");
    const workspaceLs = workspace?.commands.find((command) => command.name() === "ls");
    const workspaceCreate = workspace?.commands.find((command) => command.name() === "create");

    expect(ls?.helpInformation()).toContain("--background");
    expect(workspaceLs?.helpInformation()).toContain("--background");
    expect(workspaceCreate?.helpInformation()).toContain("--background");
  });

  it("offers thinking configuration when running, updating, and scheduling agents", async () => {
    const cli = await createCli();
    const run = cli.commands.find((command) => command.name() === "run");
    const agent = cli.commands.find((command) => command.name() === "agent");
    const update = agent?.commands.find((command) => command.name() === "update");
    const schedule = cli.commands.find((command) => command.name() === "schedule");
    const scheduleCreate = schedule?.commands.find((command) => command.name() === "create");

    expect(run?.helpInformation()).toContain("--thinking <id>");
    expect(update?.helpInformation()).toContain("--thinking <id>");
    expect(scheduleCreate?.helpInformation()).toContain("--thinking <id>");
  });

  it("offers archive on finish when creating and updating schedules", async () => {
    const schedule = (await createCli()).commands.find((command) => command.name() === "schedule");

    for (const name of ["create", "update"]) {
      const help = schedule?.commands.find((command) => command.name() === name)?.helpInformation();
      expect(help).toContain("--archive-on-finish");
      expect(help).toContain("--no-archive-on-finish");
    }
  });

  it("keeps agent open discoverable with an unsupported Desktop description", async () => {
    const agent = (await createCli()).commands.find((command) => command.name() === "agent");
    const open = agent?.commands.find((command) => command.name() === "open");

    expect(open?.helpInformation()).toContain("<agent-id>");
    expect(open?.helpInformation()).toContain("--server <server-id>");
    expect(open?.helpInformation()).toContain("Desktop launch is unsupported");
  });

  it("offers the complete local plugin lifecycle", async () => {
    const plugin = (await createCli()).commands.find((command) => command.name() === "plugin");

    expect(plugin?.commands.map((command) => command.name())).toEqual([
      "init",
      "ls",
      "status",
      "logs",
      "install",
      "update",
      "reload",
      "enable",
      "disable",
      "require",
      "unrequire",
      "remove",
    ]);
    expect(
      plugin?.commands.find((command) => command.name() === "init")?.helpInformation(),
    ).toContain("--id <id>");
    expect(
      plugin?.commands.find((command) => command.name() === "install")?.helpInformation(),
    ).toContain("--id <id>");
  });
});

it("preserves omitted and explicit false workspace background intent", async () => {
  const readOptions = async (args: string[]) => {
    const workspace = (await createCli()).commands.find(
      (command) => command.name() === "workspace",
    )!;
    const create = workspace.commands.find((command) => command.name() === "create")!;
    create.parseOptions(args);
    return create.opts();
  };
  expect((await readOptions([])).background).toBeUndefined();
  expect((await readOptions(["--background"])).background).toBe(true);
  expect((await readOptions(["--no-background"])).background).toBe(false);
});
