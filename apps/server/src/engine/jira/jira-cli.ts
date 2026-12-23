#!/usr/bin/env node
/**
 * `lastlight-jira` — the webhook reconcile tool in the agent image, run by
 * `lastlight jira webhook sync|status` (as `server db` runs `lastlight-state`).
 * It lives in core because `JiraClient` and the config loader do, and the CLI
 * may never import core. Writes to stdout: a foreground tool for a human.
 */
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { JiraApiError, JiraClient } from "./client.js";
import { hasDrift, renderPlan } from "./webhook-reconcile.js";
import { renderAutomationSetup } from "./automation-flows.js";
import {
  runWebhookSync,
  webhookCreds,
  WebhookCredsError,
  type WebhookCreds,
  type WebhookWrite,
} from "./webhook-sync.js";
import { loadConfig } from "../../config/config.js";

const USAGE = `lastlight-jira — Last Light Jira webhook tools

Usage:
  lastlight-jira automation            Print the Jira Automation flows to set up
                                       instead of the admin webhook (no writes)
  lastlight-jira webhook status        Report drift against config (no writes)
  lastlight-jira webhook sync [--yes]  Show the changes, then reconcile the admin
                                       webhook to match config once confirmed

The webhook is the one at jira.webhook.url (adopted if made by hand); no other
is ever changed. The name is only used when creating it. A url change creates a
new webhook — delete the old one in Jira.

sync shows its plan, then asks before writing; --yes skips the question (needed
in a script: with no terminal it refuses). It always sets the secret from
JIRA_WEBHOOK_SECRET, because Jira never shows the current one to compare;
status doesn't count that as drift.

Webhook management needs a Jira-ADMIN account. Supply a classic admin token as
JIRA_ADMIN_EMAIL / JIRA_ADMIN_TOKEN (forwarded in by \`lastlight jira webhook\`);
it falls back to the configured JIRA_* creds only if those are themselves admin.
No site admin? A project admin can set up Jira Automation flows instead:
\`lastlight-jira automation\` prints them, ready to paste.

Exit codes: 0 ok / in sync / declined · 1 Jira call failed · 2 usage or config
error, or sync with no terminal and no --yes · 3 \`status\` found drift
(scriptable, like \`terraform plan -detailed-exitcode\`).
`;

/** Shown when `jira.webhook.url` is unset — `sync` never guesses an endpoint. */
const NO_WEBHOOK_URL = [
  "`jira.webhook.url` is not set, so this deployment has no managed webhook — nothing to check or sync.",
  "",
  "To have `sync` manage one, set in the overlay config.yaml:",
  "  jira.webhook.url   the public https url Jira should deliver to",
  "  jira.webhook.name  what to call it if `sync` has to create it — something distinctive,",
  "                     e.g. lastlight:<deployment>",
  "",
  "Already made one by hand in Jira (Settings → System → WebHooks)? Set `jira.webhook.url`",
  "to that webhook's exact url and `sync` adopts it instead of creating another.",
];

/** `status` found drift. 1 and 2 are taken (failure / usage-config). */
export const EXIT_DRIFT = 3;

/** How `sync` asks before writing — injectable so tests need no terminal. */
export interface PromptIO {
  /** Whether there's a terminal to ask on. */
  isTTY: boolean;
  ask(question: string): Promise<string>;
}

const terminalIO: PromptIO = {
  isTTY: process.stdin.isTTY === true,
  async ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
};

/** How much of Jira's error body to show. */
const ERROR_BODY_MAX = 500;

/**
 * The useful part of a Jira error body: `errorMessages` + field `errors`, else
 * `message`, else the raw text — collapsed and capped. Empty ⇒ undefined.
 */
export function jiraErrorDetail(body: string): string | undefined {
  const raw = body.trim();
  if (!raw) return undefined;
  let detail = raw;
  try {
    const j = JSON.parse(raw) as {
      errorMessages?: unknown;
      errors?: unknown;
      message?: unknown;
    };
    const parts: string[] = [];
    if (Array.isArray(j.errorMessages)) parts.push(...j.errorMessages.map(String));
    if (j.errors && typeof j.errors === "object") {
      for (const [k, v] of Object.entries(j.errors)) parts.push(`${k}: ${String(v)}`);
    }
    if (parts.length === 0 && typeof j.message === "string") parts.push(j.message);
    if (parts.length > 0) detail = parts.join("; ");
  } catch {
    // Not JSON — show it as-is.
  }
  detail = detail.replace(/\s+/g, " ");
  return detail.length > ERROR_BODY_MAX ? `${detail.slice(0, ERROR_BODY_MAX)}…` : detail;
}

/** Whether the last line written was blank — so `gap()` never doubles one. */
let lastBlank = true;

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
  lastBlank = line === "" || line.endsWith("\n");
}

/** A blank line between sections — unless one was just written. */
function gap(): void {
  if (!lastBlank) out();
}

const WRITE_VERB: Record<WebhookWrite["op"], string> = {
  create: "created",
  update: "updated",
  delete: "deleted duplicate",
};

function renderWrite(w: WebhookWrite): string {
  return `✓ ${WRITE_VERB[w.op]} ${w.name}${w.id ? ` (id ${w.id})` : ""}`;
}

/**
 * `automation`: the Jira Automation flows for a project admin to set up in place
 * of the admin webhook (#501 phase 6), with the bot's account id filled in. Only
 * the runtime credential is used (one `myself` call); nothing is written.
 */
async function printAutomation(): Promise<number> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    out(`Could not load config: ${(err as Error).message}`);
    return 2;
  }
  const jira = cfg.jira;
  if (!jira) {
    out("Jira is not enabled — set `jira.enabled` in the overlay and the JIRA_* secrets.");
    return 2;
  }
  let me;
  try {
    me = await new JiraClient(jira).myself();
  } catch (err) {
    out(`Couldn't look up the bot account in Jira: ${(err as Error).message}`);
    return 1;
  }
  for (const line of renderAutomationSetup({
    botAccountId: me.accountId,
    ...(me.displayName ? { botName: me.displayName } : {}),
    triggerLabel: jira.triggerLabel,
    projects: Object.keys(jira.projects).sort(),
    url: jira.webhook.url,
  })) {
    out(line);
  }
  return 0;
}

export async function runJiraCli(argv: string[], io: PromptIO = terminalIO): Promise<number> {
  lastBlank = true;
  const [command, sub, ...flags] = argv;
  if (command === "help" || command === undefined) {
    out(USAGE);
    return command ? 0 : 2;
  }
  if (command === "automation") {
    if (sub !== undefined) {
      out("Usage: lastlight-jira automation");
      return 2;
    }
    return printAutomation();
  }
  if (command !== "webhook") {
    out(`Unknown command "${command}".\n`);
    out(USAGE);
    return 2;
  }
  const yes = sub === "sync" && flags.length === 1 && flags[0] === "--yes";
  if ((sub !== "sync" && sub !== "status") || (flags.length > 0 && !yes)) {
    out("Usage: lastlight-jira webhook sync [--yes] | status");
    return 2;
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    out(`Could not load config: ${(err as Error).message}`);
    return 2;
  }
  const jira = cfg.jira;

  if (!jira) {
    out("Jira is not enabled — set `jira.enabled` in the overlay and the JIRA_* secrets.");
    return 2;
  }
  if (!jira.webhook.url) {
    for (const line of NO_WEBHOOK_URL) out(line);
    return 2;
  }
  if (Object.keys(jira.projects).length === 0) {
    out("`jira.projects` is empty — no projects to scope the webhook to.");
    return 2;
  }

  // Resolve the credential before any Jira call: half an admin pair is a usage
  // error (exit 2), and the operator should see which credential is in play.
  let creds: WebhookCreds;
  try {
    creds = webhookCreds(jira, {
      email: process.env.JIRA_ADMIN_EMAIL,
      token: process.env.JIRA_ADMIN_TOKEN,
    });
  } catch (err) {
    if (err instanceof WebhookCredsError) {
      out(err.message);
      return 2;
    }
    throw err;
  }
  out(`using ${creds.describe}`);

  try {
    let wrote = false;
    let noTerminal = false;
    const { plan, applied, declined } = await runWebhookSync(jira, {
      apply: sub === "sync",
      creds,
      // The plan before any write, so a failed sync still shows what it meant to do.
      onPlan: (p, desired) => {
        gap();
        for (const line of renderPlan(p, desired, sub)) out(line);
      },
      // Ask before writing, unless --yes. With no terminal, refuse rather than
      // hang or assume yes.
      confirm: async () => {
        if (yes) return true;
        gap();
        if (!io.isTTY) {
          noTerminal = true;
          return false;
        }
        return /^y(es)?$/i.test((await io.ask("Apply these changes? [y/N] ")).trim());
      },
      // Each write as it lands, so a failure part-way shows what already changed.
      onWrite: (w) => {
        if (!wrote) gap();
        wrote = true;
        out(renderWrite(w));
      },
    });
    if (sub === "status") {
      // Only drift `sync` won't fix left (a disabled webhook, one Jira lists
      // without an id): don't tell the operator to run it.
      const syncWontFix = plan.action === "update" && plan.changed.length === 0 && plan.duplicates.length === 0;
      gap();
      if (!hasDrift(plan)) {
        out("in sync.");
        return 0;
      }
      out(
        !syncWontFix
          ? "drift — run `lastlight jira webhook sync` to reconcile."
          : plan.unmanageable.length > 0
            ? "drift — a webhook at this url has no id (see note): it delivers every event twice, and only Jira can remove it; `sync` won't change that."
            : "drift — the webhook is disabled in Jira (see note); `sync` won't change that.",
      );
      return EXIT_DRIFT;
    }
    if (declined) {
      if (noTerminal) {
        out("No terminal to confirm on — re-run with --yes to apply without asking. Nothing written.");
        return 2;
      }
      out("Not applied — nothing written.");
      return 0;
    }
    gap();
    if (applied) out("applied.");
    if (plan.disabled) out("the webhook is still disabled in Jira (see note) — sync doesn't re-enable it.");
    return 0;
  } catch (err) {
    gap();
    if (err instanceof JiraApiError && (err.status === 401 || err.status === 403)) {
      // 401: the credential wasn't accepted (seen: expired classic, scoped).
      // 403: accepted, request refused. The fix also depends on which credential.
      const label = err.status === 401 ? "Unauthorized" : "Forbidden";
      const fix =
        creds.source === "runtime"
          ? "no admin credential was supplied, and Jira refused the runtime one (a scoped or non-admin " +
            "token can't manage webhooks) — set JIRA_ADMIN_EMAIL and JIRA_ADMIN_TOKEN (a classic token " +
            "from a site admin)."
          : err.status === 401
            ? "Jira didn't accept the admin credential — check JIRA_ADMIN_EMAIL and JIRA_ADMIN_TOKEN, " +
              "and that the token is a classic API token that hasn't expired."
            : "Jira accepted the admin credential but refused the request — check the account has " +
              "Jira admin (\"Administer Jira\").";
      out(
        `${label} (${err.status}). Webhook management needs a Jira-admin account: ${fix} ` +
          "No site admin? A project admin can set up Jira Automation flows instead: `lastlight jira automation` prints them.",
      );
    } else {
      out(`Failed: ${(err as Error).message ?? String(err)}`);
    }
    if (err instanceof JiraApiError) {
      const detail = jiraErrorDetail(err.body);
      if (detail) out(`Jira said: ${detail}`);
    }
    return 1;
  }
}

/**
 * Whether this module is the program being run (not imported by tests).
 * `import.meta.url` is the real, URL-encoded path, while `argv[1]` may be the
 * bin symlink — so resolve and encode `argv[1]` the same way before comparing.
 */
export function isDirectRun(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false; // argv[1] isn't a file (e.g. `node -e`) — not us.
  }
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  process.exitCode = await runJiraCli(process.argv.slice(2));
}
