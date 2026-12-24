import { afterEach, describe, it, expect, vi } from "vitest";
import { jiraAutomationArgv, jiraCommand, jiraWebhookArgv, JIRA_CLI_PATH } from "../src/jira-cli.js";
import { runStep, runStepExit } from "../src/cli-server.js";

describe("jiraWebhookArgv", () => {
  it("runs the core bin in a one-off container, admin creds forwarded by name", () => {
    const argv = jiraWebhookArgv("sync");
    expect(argv).toEqual([
      "run",
      "--rm",
      "--no-deps",
      "-e",
      "JIRA_ADMIN_EMAIL",
      "-e",
      "JIRA_ADMIN_TOKEN",
      "--entrypoint",
      "node",
      "agent",
      JIRA_CLI_PATH,
      "webhook",
      "sync",
    ]);
  });

  it("forwards admin creds by NAME only — no value ever on the args line", () => {
    const argv = jiraWebhookArgv("status");
    // `-e NAME` (not `-e NAME=value`) → value inherited from the host env.
    expect(argv).toContain("-e");
    expect(argv.some((a) => a.includes("JIRA_ADMIN_TOKEN="))).toBe(false);
    expect(argv.some((a) => a.includes("="))).toBe(false);
  });

  it("ends with --yes only when asked", () => {
    expect(jiraWebhookArgv("sync", true).slice(-2)).toEqual(["sync", "--yes"]);
    expect(jiraWebhookArgv("sync")).not.toContain("--yes");
  });

  it("carries the invariant flags and the right subcommand", () => {
    for (const sub of ["sync", "status"] as const) {
      const argv = jiraWebhookArgv(sub);
      expect(argv).toContain("--no-deps"); // never start the egress sidecars
      expect(argv).toContain("--rm");
      expect(argv.slice(argv.indexOf("--entrypoint"), argv.indexOf("--entrypoint") + 2)).toEqual([
        "--entrypoint",
        "node",
      ]);
      expect(argv.at(-1)).toBe(sub);
      expect(argv).toContain(JIRA_CLI_PATH);
    }
  });
});

describe("jiraAutomationArgv (#501 phase 6)", () => {
  it("runs `lastlight-jira automation` in a one-off container, with no admin credential", () => {
    const argv = jiraAutomationArgv();
    expect(argv).toEqual(["run", "--rm", "--no-deps", "--entrypoint", "node", "agent", JIRA_CLI_PATH, "automation"]);
    expect(argv.join(" ")).not.toMatch(/JIRA_ADMIN/);
  });
});

describe("jira help", () => {
  it("reads the admin token at a prompt, never `export JIRA_ADMIN_TOKEN=…` (shell history)", { timeout: 60_000 }, async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "cli.ts"), "jira", "help"],
      { env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } },
    );
    expect(stdout).toMatch(/printf 'Jira admin token: '; read -rs JIRA_ADMIN_TOKEN; echo\n\s*export JIRA_ADMIN_TOKEN\n/);
    expect(stdout).not.toMatch(/JIRA_ADMIN_TOKEN=/);
    // sudo -i clears the env (sudoers: "initialize the environment regardless of env_reset").
    expect(stdout).toMatch(/become the service user FIRST \(sudo -u lastlight -i\)/);
    // Identity is the url (5d): adopt at that url, name only on create, url change ⇒ delete old by hand.
    expect(stdout).toMatch(/the url is its whole identity/);
    expect(stdout).toMatch(/adopting a webhook made by hand at that url/);
    expect(stdout).toMatch(/jira\.webhook\.name is only what a NEW webhook is called/);
    expect(stdout).toMatch(/Make it distinctive \(e\.g\. lastlight:<deployment>\)/);
    expect(stdout).toMatch(/Changing the url creates a new webhook[\s\S]*delete it in Jira yourself/);
  });
});

describe("`lastlight jira webhook help`", () => {
  it("prints the jira help (exit 0) rather than a usage error", { timeout: 60_000 }, async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "cli.ts"), "jira", "webhook", "help"],
      { env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } },
    );
    expect(stdout).toMatch(/lastlight jira webhook status/);
  });
});

describe("argument handling", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("an extra argument is a usage error — nothing runs", async () => {
    const run = vi.fn(async () => 0);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await jiraCommand(["webhook", "sync", "foo"], { home: "/srv/ll" }, run);
    expect(run).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
    err.mockRestore();
  });

  it("`jira webhook sync help` is a usage error, not help that silently drops the sync", { timeout: 60_000 }, async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const res = await promisify(execFile)(
      process.execPath,
      [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "cli.ts"), "jira", "webhook", "sync", "help", "--home", "/nonexistent"],
      { env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } },
    ).then(
      () => ({ code: 0, stderr: "" }),
      (e: { code: number; stderr: string }) => ({ code: e.code, stderr: e.stderr }),
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/Usage: lastlight jira webhook sync \[--yes\] \| status  ·  lastlight jira automation/);
  });

  it("`automation` runs the core bin's automation command; extra words or --yes are a usage error", async () => {
    const run = vi.fn(async () => 0);
    await jiraCommand(["automation"], { home: "/srv/ll" }, run);
    expect((run.mock.calls[0] as unknown as [string, string, string[]])[2]).toEqual(jiraAutomationArgv());
    run.mockClear();
    await jiraCommand(["automation", "now"], { home: "/srv/ll" }, run);
    await jiraCommand(["automation"], { home: "/srv/ll", yes: true }, run);
    expect(run).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });

  it("`sync --yes` forwards --yes into the container", async () => {
    const run = vi.fn(async () => 0);
    await jiraCommand(["webhook", "sync"], { home: "/srv/ll", yes: true }, run);
    expect((run.mock.calls[0] as unknown as [string, string, string[]])[2].slice(-3)).toEqual(["webhook", "sync", "--yes"]);
  });

  it("plain `sync` forwards no --yes, so the bin asks", async () => {
    const run = vi.fn(async () => 0);
    await jiraCommand(["webhook", "sync"], { home: "/srv/ll" }, run);
    expect((run.mock.calls[0] as unknown as [string, string, string[]])[2]).not.toContain("--yes");
  });

  it("`status --yes` is a usage error — nothing runs", async () => {
    const run = vi.fn(async () => 0);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await jiraCommand(["webhook", "status"], { home: "/srv/ll", yes: true }, run);
    expect(run).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
    err.mockRestore();
  });

  it("the real CLI hands its --yes flag to the jira command", { timeout: 60_000 }, async () => {
    // `status --yes` is refused only if cli.ts passes the parsed flag through.
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { fileURLToPath } = await import("node:url");
    const { join } = await import("node:path");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const res = await promisify(execFile)(
      process.execPath,
      [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "cli.ts"), "jira", "webhook", "status", "--yes", "--home", "/nonexistent"],
      { env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } },
    ).then(
      () => ({ code: 0, stderr: "" }),
      (e: { code: number; stderr: string }) => ({ code: e.code, stderr: e.stderr }),
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/Usage: lastlight jira webhook sync \[--yes\] \| status/);
  });
});

describe("exit codes pass through — status's exit 3 is an answer, not a failure", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it.each([0, 1, 2, 3])("the bin exits %i ⇒ lastlight exits the same, without throwing", async (code) => {
    const run = vi.fn(async () => code);
    await expect(jiraCommand(["webhook", "status"], { home: "/srv/ll" }, run)).resolves.toBeUndefined();
    expect(process.exitCode).toBe(code);
    expect(run).toHaveBeenCalledWith("/srv/ll", "Checking the Jira webhook", jiraWebhookArgv("status"));
  });

  it("…while runStep (every `lastlight server` command) still rejects on non-zero, naming a signal", async () => {
    await expect(runStep("Build", process.execPath, ["-e", "process.exit(2)"])).rejects.toThrow("Build failed (exit 2)");
    await expect(
      runStep("Build", process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]),
    ).rejects.toThrow("Build failed (exit signal)");
    await expect(runStep("Build", process.execPath, ["-e", ""])).resolves.toBeUndefined();
  });

  it("runStepExit resolves with a real child's exit code", async () => {
    await expect(runStepExit("t", process.execPath, ["-e", "process.exit(3)"])).resolves.toBe(3);
    await expect(runStepExit("t", process.execPath, ["-e", ""])).resolves.toBe(0);
  });
});
