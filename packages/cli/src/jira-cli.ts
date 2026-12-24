/**
 * `lastlight jira webhook sync|status` (#501 §2) — host-local; like `server db`,
 * the work runs in the agent image (`lastlight-jira`) because the CLI may never
 * import core. The operator's admin credential is forwarded by NAME, so its
 * value never reaches the args line. (The help's `printf …; read -rs` keeps the
 * token out of shell history; `read`'s own prompt flag differs in bash and zsh.)
 */
import { composeRunExit, type ServerOpts } from "./cli-server.js";
import { resolveServerHome } from "./cli-config.js";

/** Where `lastlight-jira` lives inside the agent image (see apps/server package.json bin). */
export const JIRA_CLI_PATH = "/app/dist/engine/jira/jira-cli.js";

/**
 * `docker compose run` args for `lastlight-jira webhook <sub>`: `--no-deps`
 * (don't start the egress sidecars), `--entrypoint node` (don't boot the
 * harness), `-e JIRA_ADMIN_*` by name only (value inherited from the host env).
 */
export function jiraWebhookArgv(sub: "sync" | "status", yes = false): string[] {
  return [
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
    sub,
    ...(yes ? ["--yes"] : []),
  ];
}

/**
 * `docker compose run` args for `lastlight-jira automation` (#501 phase 6): the
 * Automation flows to set up in place of the admin webhook. It uses only the
 * runtime credential, so no admin pair is forwarded.
 */
export function jiraAutomationArgv(): string[] {
  return ["run", "--rm", "--no-deps", "--entrypoint", "node", "agent", JIRA_CLI_PATH, "automation"];
}

/**
 * `lastlight jira webhook sync|status` and `lastlight jira automation`. The bin's exit code is passed through
 * as-is (0 ok, 1 Jira failure, 2 usage/config, 3 drift) — it's the answer, so
 * a non-zero one isn't a CLI failure.
 */
export async function jiraCommand(
  args: string[],
  opts: ServerOpts & { yes?: boolean },
  run: typeof composeRunExit = composeRunExit,
): Promise<void> {
  const [group, sub, ...extra] = args;
  if (group === "automation" && sub === undefined && !opts.yes) {
    process.exitCode = await run(resolveServerHome(opts.home), "Printing the Jira Automation flows", jiraAutomationArgv());
    return;
  }
  if (group !== "webhook" || (sub !== "sync" && sub !== "status") || extra.length > 0 || (opts.yes && sub !== "sync")) {
    console.error("Usage: lastlight jira webhook sync [--yes] | status  ·  lastlight jira automation");
    process.exitCode = 2;
    return;
  }
  const home = resolveServerHome(opts.home);
  const label = sub === "sync" ? "Reconciling the Jira webhook" : "Checking the Jira webhook";
  process.exitCode = await run(home, label, jiraWebhookArgv(sub, opts.yes === true));
}
