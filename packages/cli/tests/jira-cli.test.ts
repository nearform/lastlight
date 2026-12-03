import { describe, it, expect } from "vitest";
import { jiraWebhookArgv, JIRA_CLI_PATH } from "../src/jira-cli.js";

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

describe("jira help", () => {
  it("reads the admin token at a prompt, never `export JIRA_ADMIN_TOKEN=…` (shell history)", async () => {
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
