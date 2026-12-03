/**
 * `lastlight jira webhook sync|status` (#501 §2) — host-local; like `server db`,
 * the work runs in the agent image (`lastlight-jira`) because the CLI may never
 * import core. The operator's admin credential is forwarded by NAME, so its
 * value never reaches the args line. (The help's `printf …; read -rs` keeps the
 * token out of shell history; `read`'s own prompt flag differs in bash and zsh.)
 */
import { composeRun, type ServerOpts } from "./cli-server.js";
import { resolveServerHome } from "./cli-config.js";

/** Where `lastlight-jira` lives inside the agent image (see apps/server package.json bin). */
export const JIRA_CLI_PATH = "/app/dist/engine/jira/jira-cli.js";

/**
 * `docker compose run` args for `lastlight-jira webhook <sub>`: `--no-deps`
 * (don't start the egress sidecars), `--entrypoint node` (don't boot the
 * harness), `-e JIRA_ADMIN_*` by name only (value inherited from the host env).
 */
export function jiraWebhookArgv(sub: "sync" | "status"): string[] {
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
  ];
}

/** `lastlight jira webhook sync|status`. */
export async function jiraCommand(args: string[], opts: ServerOpts): Promise<void> {
  const [group, sub] = args;
  if (group !== "webhook" || (sub !== "sync" && sub !== "status")) {
    console.error("Usage: lastlight jira webhook sync|status");
    process.exitCode = 2;
    return;
  }
  const home = resolveServerHome(opts.home);
  const label = sub === "sync" ? "Reconciling the Jira webhook" : "Checking the Jira webhook";
  await composeRun(home, label, jiraWebhookArgv(sub));
}
