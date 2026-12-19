#!/usr/bin/env node

/**
 * Last Light CLI — `lastlight`.
 *
 * A thin client for a running Last Light instance. It does NOT run agents
 * itself; it POSTs triggers and reads the instance's admin API over HTTP.
 *
 *   lastlight login [url]            Authenticate (browser) + save the token
 *   lastlight use [server]           Switch servers; with none named, pick from a list
 *   lastlight <github-url|ref>       Triage that issue (default — cheap)
 *   lastlight build <ref>            Run the FULL build cycle
 *   lastlight workflow list          Inspect recent workflow runs
 *   lastlight workflow retry <id>    Re-run a failed or cancelled run from where it stopped
 *   lastlight session log <id> -f    Tail a sandbox session live
 *   lastlight logs search "<text>"   Search execution errors / transcripts
 *
 * Auth + target resolution (`src/cli-config.ts`): `--url`/`--token` →
 * `LASTLIGHT_URL`/`LASTLIGHT_TOKEN` env → the current server in
 * `~/.lastlight/config.json` (which remembers every server `login` signed in
 * to; `use` switches) → `http://localhost:8644`.
 */
import http from "node:http";
import crypto from "node:crypto";
import readline from "node:readline";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openBrowser } from "./open-browser.js";
import * as p from "@clack/prompts";
import chalk from "chalk";
import {
  resolveTarget,
  saveConfig,
  loadConfig,
  listServers,
  serverPickerOptions,
  useServer,
  forgetServer,
  matchServer,
  normalizeServerUrl,
  tokenIsExpired,
  DEFAULT_URL,
} from "./cli-config.js";
import { refreshSavedToken } from "./token-refresh.js";
import { exchangeLoginCode } from "./login-handoff.js";
import { table, age, colorStatus, checkmark, execMark, followSSE, serverHealth, renderServerHealth, authStatus, renderAuthStatus, type ServerHealth } from "./cli-format.js";
import { renderTimeline, renderMessage, renderRaw } from "./cli-timeline.js";

// ── arg parsing ────────────────────────────────────────────────────────────

const BOOLEAN_FLAGS = new Set([
  "json", "follow", "f", "no-browser", "password", "help", "h", "full",
  "version", "v",
  // `server` lifecycle flags
  "no-core", "no-overlay", "no-build", "no-prune", "yes", "local",
  // `server db migrate` — count without writing / wipe the target first
  "dry-run", "truncate",
  // `setup` mode selectors (skip the interactive client/server prompt)
  "client", "server",
  // `fork` / `repo fork` — overwrite existing files; `fork <workflow>` — also
  // its prompts + skills / what changed upstream since the fork
  "force", "with-assets", "upstream-diff",
  // `server update` — deploy without the in-image overlay workflow check
  "skip-workflow-check",
  // `repo config show` — make the server bypass its repo-layer TTL
  "refresh",
  // `skills install` — skip the claude marketplace path, copy skill dirs directly
  // (and `--local`, shared with `update`, forces the bundled marketplace source)
  "no-marketplace",
  // `mcp login` — complete the sign-in from a pasted redirect URL, or
  // through the instance's public callback instead of the CLI's loopback listener
  "paste", "public",
]);

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true;
      } else {
        // value flag: consume next arg if present and not another flag
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[body] = next;
          i++;
        } else {
          flags[body] = true;
        }
      }
    } else if (a.startsWith("-") && a.length > 1 && a !== "-") {
      const short = a.slice(1);
      flags[short] = true; // -f
    } else {
      positionals.push(a);
    }
  }
  if (flags.f) flags.follow = true;
  if (flags.h) flags.help = true;
  if (flags.v) flags.version = true;
  return { positionals, flags };
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const JSON_OUT = flags.json === true;

function out(human: string, data?: unknown): void {
  if (JSON_OUT) {
    console.log(JSON.stringify(data ?? {}, null, 2));
  } else {
    console.log(human);
  }
}

function die(msg: string): never {
  console.error(chalk.red(msg));
  process.exit(1);
}

/**
 * This CLI's version, read from the bundled package.json. Resolves for both the
 * compiled (`dist/cli.js` → `..` = package root) and dev (`src/cli.ts` → `..` =
 * package root) layouts — same one-level trick fork-cli/skills-install use
 * (locked decision 12: the entry sits one level below the package root).
 */
function cliVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────

function target() {
  try {
    return resolveTarget({
      url: typeof flags.url === "string" ? flags.url : undefined,
      token: typeof flags.token === "string" ? flags.token : undefined,
    });
  } catch (err) {
    die((err as Error).message);
  }
}

function authHeaders(token: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function handle(res: Response, path: string): Promise<any> {
  if (res.status === 401) {
    die("Not logged in or token expired — run: lastlight login");
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    die(`Request failed (${res.status}) on ${path}: ${JSON.stringify(data)}`);
  }
  return data;
}

let refreshChecked = false;

/**
 * Renew the saved token for the server this command targets (which need not be
 * the current one) once fewer than `REFRESH_WHEN_UNDER_SECONDS` remain — never
 * an env/flag-supplied one, which we don't own (`token-refresh.ts`). A refusal
 * means the session is over: an expired token dies here with a sign-in hint;
 * one with time left warns once and the command proceeds. Offline or a server
 * error leaves the old token in place. Runs at most once per process.
 */
async function ensureFreshToken(): Promise<void> {
  if (refreshChecked) return;
  refreshChecked = true;
  if (typeof flags.token === "string" || process.env.LASTLIGHT_TOKEN) return;
  const saved = target();
  if (!saved.remembered || !saved.token) return;
  const outcome = await refreshSavedToken({ url: saved.url, token: saved.token });
  if (outcome.kind === "refreshed") {
    saveConfig({ url: saved.url, token: outcome.token }, { makeCurrent: false });
  } else if (outcome.kind === "refused") {
    if (outcome.expired) die(outcome.message);
    console.error(chalk.yellow(outcome.message));
  }
}

async function apiGet(path: string): Promise<any> {
  await ensureFreshToken();
  const t = target();
  let res: Response;
  try {
    res = await fetch(`${t.url}${path}`, { headers: authHeaders(t.token) });
  } catch (e) {
    return die(`Cannot reach ${t.url} — is the server running? (${(e as Error).message})`);
  }
  return handle(res, path);
}

async function apiPost(path: string, body: unknown): Promise<any> {
  await ensureFreshToken();
  const t = target();
  let res: Response;
  try {
    res = await fetch(`${t.url}${path}`, {
      method: "POST",
      headers: authHeaders(t.token),
      body: JSON.stringify(body),
    });
  } catch (e) {
    return die(`Cannot reach ${t.url} — is the server running? (${(e as Error).message})`);
  }
  return handle(res, path);
}

/**
 * `apiPost` for endpoints whose REFUSALS are answers rather than errors — today
 * `pr retry`, where "the hold label beat you" and "another run owns this PR" are
 * 409s the caller has to render, not stack traces. Same request as `apiPost`;
 * the only difference is that a non-2xx comes back instead of exiting. A 401
 * still dies, because that is about the caller's session, not the request.
 */
async function apiPostStatus(path: string, body: unknown): Promise<{ status: number; data: any }> {
  return apiRequestStatus("POST", path, body);
}

/** {@link apiPostStatus} for any method (`lastlight mcp logout` DELETEs). */
async function apiRequestStatus(
  method: "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  await ensureFreshToken();
  const t = target();
  let res: Response;
  try {
    res = await fetch(`${t.url}${path}`, {
      method,
      headers: authHeaders(t.token),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    return die(`Cannot reach ${t.url} — is the server running? (${(e as Error).message})`);
  }
  if (res.status === 401) die("Not logged in or token expired — run: lastlight login");
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function num(flag: string | boolean | undefined, fallback: number): number {
  const n = typeof flag === "string" ? parseInt(flag, 10) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

// ── trigger commands — shape tables ────────────────────────────────────────
//
// Shared by the help screens and by `cmdSkill`, so the usage a user is shown is
// the usage the dispatcher actually enforces. Declared here (above HELP_TOPICS)
// because the topic strings below are built from them at module load.

const SKILL_MAP: Record<string, string> = {
  triage: "issue-triage", review: "pr-review", health: "repo-health", security: "security-review",
  verify: "verify", "qa-test": "qa-test", demo: "demo",
};

/** Commands that scan a whole repository — an issue/PR number means nothing. */
const REPO_LEVEL_ONLY = new Set(["health", "security"]);
/** Commands that take free text after the target (a claim, steps, demo notes). */
const TAKES_CLAIM = new Set(["verify", "qa-test", "demo"]);

/** A well-formed `owner/repo` — no ref, no number, no stray path segment. */
const OWNER_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Words a user types when they want help, never a repository. */
const HELP_WORDS = new Set(["help", "--help", "-h", "-?", "?"]);

function triggerUsage(name: string): string {
  const target = REPO_LEVEL_ONLY.has(name) ? "<owner/repo>" : "<owner/repo[#N]> | <github-url>";
  const claim = TAKES_CLAIM.has(name) ? ` [-- "<claim or steps>"]` : "";
  return `lastlight ${name} ${target}${claim}`;
}

const TRIGGER_BLURB: Record<string, string> = {
  triage: "Triage one issue, or every open issue in the repo",
  review: "Review one PR, or every open PR in the repo",
  health: "Weekly repository health report",
  security: "Security review of the repository",
  verify: "Test a claim against the code → pass/fail",
  "qa-test": "Drive a flow end-to-end → pass/fail",
  demo: "Record a demo of the change",
};

// ── help ───────────────────────────────────────────────────────────────────

// Per-command detail, shown by `lastlight <cmd> help` (or `<cmd> --help`). The
// top-level HELP below stays a compact index; each subcommand-bearing command
// keeps its full usage here so no single screen sprawls. Keys are command names.
const HELP_TOPICS: Record<string, string> = {
  workflow: `
${chalk.bold("Workflow")} (inspect + retry workflow runs on the instance)
  lastlight workflow list [--status s] [--workflow name] [--limit n]
  lastlight workflow log <id> [--follow]
  lastlight workflow retry <id>      Re-run a failed or cancelled run from where it stopped
  lastlight workflow graph [overlayDir]
                                     ${chalk.dim("(host-local)")} Extract the overlay's workflows/*.ts graphs into
                                     <overlay>/workflow-graphs/ for the dashboard ${chalk.dim("(server update runs it)")}
                                     ${chalk.dim("[--home <core checkout>]")}`,

  session: `
${chalk.bold("Session")} (read agent session transcripts)
  lastlight session list [--limit n]
  lastlight session log <id> [--follow] [--since n] [--full]   ${chalk.dim("(--full = raw, unformatted dump)")}`,

  activity: `
${chalk.bold("Activity")} (the audit stream — who did what, when)
  lastlight activity [--actor login] [--action verb] [--target type:id] [--since iso] [--limit n]

  Verbs: login, workflow.trigger|retry|cancel|toggle, approval.approve|reject,
         cron.fire|trigger|toggle, config.edit, container.kill, artifact.edit, pr.retry
         issue.dispatch   ${chalk.dim("(a build started from the pipeline board)")}
         issue.stage   ${chalk.dim("(a card dragged between pipeline-board columns \u2014 a label write, not a dispatch)")}
         autonomy.skip   ${chalk.dim("(not a person's action \u2014 a build the harness refused on a budget)")}
         managed-repos.approve|remove|require-approval   ${chalk.dim("(Config \u2192 Managed repos)")}
         harness-settings.reset   ${chalk.dim("(a dashboard setting handed back to the config file)")}
         mcp.login|login.complete|logout   ${chalk.dim("(an MCP server signed in or out \u2014 Config \u2192 Connections, lastlight mcp)")}
         auth.revoke-all   ${chalk.dim("(every admin session signed out \u2014 lastlight auth revoke-all)")}
  ${chalk.dim("A row with no actor is a password session — authenticated, but carrying no login.")}`,

  logs: `
${chalk.bold("Logs")} (search the harness logs)
  lastlight logs search "<text>" [--scope errors|messages|all] [--limit n]`,

  approvals: `
${chalk.bold("Approvals")} (resolve approval gates)
  lastlight approvals list
  lastlight approvals approve <id> [--reason "..."]
  lastlight approvals reject <id> [--reason "..."]`,

  stats: `
${chalk.bold("Stats")}
  lastlight stats [--daily n | --hourly n]`,

  cron: `
${chalk.bold("Cron")} (list + trigger scheduled jobs on the instance — handy for testing)
  lastlight cron list                Table of crons: schedule, next/last run, status
  lastlight cron trigger <name>      Run a cron now (fire-and-forget; fans out one run per repo/PR)
  lastlight cron enable <name>       Enable a disabled cron
  lastlight cron disable <name>      Disable a cron
                                     ${chalk.dim("[--json on any]. Omit <name> for an interactive picker.")}`,

  mcp: `
${chalk.bold("MCP")} (the instance's MCP servers and their OAuth sign-in)
  lastlight mcp list                 Every configured server: where, how it authenticates, sign-in state, token expiry
  lastlight mcp login <server>       Sign the instance in to an OAuth server: prints + opens the authorization URL,
                                     catches the browser's redirect on a local 127.0.0.1 listener (any free port)
                                     and hands it to the instance. The browser must run on this machine.
  lastlight mcp login <server> --paste
                                     The browser is on another machine (a remote shell): paste the URL it lands on
  lastlight mcp login <server> --public
                                     Redirect to the instance's own public callback (<PUBLIC_URL>/oauth/mcp/callback)
                                     for a provider that needs it; the CLI waits for the instance to report back
  lastlight mcp logout <server>      Forget the instance's tokens for that server
                                     ${chalk.dim("Sign in with a service account: every run that uses the server acts as that identity.")}`,

  pr: `
${chalk.bold("PR")} (act on a pull request the instance stopped on)
  lastlight pr retry <owner/repo#N> [reason]
                                     Tell the bot to have another go — re-arms the attempt
                                     counter AND the cost window, and re-runs the workflow
                                     that got stuck. The reason is recorded and reaches the
                                     next attempt as a note. ${chalk.dim("[--json]")}
  ${chalk.dim("Same effect as commenting `@<bot> retry` on the PR, or removing `requires-human`.")}
  ${chalk.dim("Refused (exit 1) if the PR carries the hold label, another run owns it, or it")}
  ${chalk.dim("could not be read — the hold beats a retry outright, by design.")}`,

  server: `
${chalk.bold("Server")} (host-local — run on the server; manages the docker stack)
  lastlight server setup             Scaffold/adopt the working dir; create or clone the overlay (+ gh repo)
  lastlight server build             Build the docker images from source (run before the first start)
  lastlight server list              The lastlight-* containers
  lastlight server logs [service|container] [--tail n] [--since 10m] [--follow]
  lastlight server start [service]   docker compose up -d
  lastlight server stop [service]    Stop one service, or the whole stack (down)
  lastlight server restart [service] Restart a service (default: agent)
  lastlight server update            Pull core + overlay, fetch prebuilt images, recreate, restart sidecars
                                     [--no-core] [--no-overlay] [--no-build] [--no-prune] [--local] [--yes]
                                     [--skip-workflow-check]
                                     ${chalk.dim("(pulls prebuilt images from GHCR by default; --local builds from source; prunes old image versions unless --no-prune)")}
                                     ${chalk.dim("(an overlay's workflows/*.ts are typechecked in the new image before anything restarts)")}
  lastlight server status            Compose state + core/overlay version drift
  lastlight server db check          Can the agent reach its state database? ${chalk.dim("[--url <url>]")}
  lastlight server db migrate        Copy the SQLite state into Postgres — one way, verified
                                     ${chalk.dim("[--to <postgres url>, default: the container's DATABASE_URL]")}
                                     ${chalk.dim("[--from <path>] [--driver pg|neon] [--batch n] [--dry-run] [--truncate]")}
  ${chalk.dim("Working dir resolves from --home, then LASTLIGHT_HOME, then ~/.lastlight, then ~/lastlight.")}`,

  fork: `
${chalk.bold("Fork")} (host-local — copy built-ins into the deployment overlay)
  lastlight fork                     List forkable workflows + agent-context (marks what's forked)
  lastlight fork <workflow>          Copy the workflow's TypeScript to instance/workflows/<workflow>.ts
                                     ${chalk.dim('(replaces the built-in; version "<v>-fork.1", forkedFrom recorded)')}
                                     [--with-assets] also copy the prompts + skills it declares
  lastlight fork <workflow> --upstream-diff
                                     What changed in the built-in since the fork (run in the overlay)
  lastlight fork all                 Copy every prompt + skill + agent-context file (no workflow code)
  lastlight fork agent-context       Copy soul.md / rules.md / security.md into instance/
  lastlight fork agent-context <f>   Copy a single agent-context file (e.g. soul.md)
  lastlight fork classifier          Copy the base intent-classifier prompts
  lastlight fork sandbox [name]      Scaffold a sandbox profile image (Dockerfile + CI build)
                                     [--home <core checkout>] [--force to overwrite existing]
                                     Reads the built-ins this CLI ships (its own version, no checkout
                                     needed); --home reads them from a core checkout instead.`,

  repo: `
${chalk.bold("Repo")} (a managed repo's own .lastlight/ config layer — run inside your code repo)
  lastlight repo fork                List what a repo may override into ./.lastlight/
  lastlight repo fork all            Every workflow's prompts + skills + agent-context + classifier
  lastlight repo fork <workflow>     A workflow's PROMPTS + SKILLS ${chalk.dim("(never its code — that stays the operator's)")}
  lastlight repo fork agent-context [file]
                                     Copy agent-context/*.md ${chalk.dim("(ADDITIVE only — rename before committing)")}
  lastlight repo fork classifier     The base intent-classifier prompts
                                     ${chalk.dim("[--home <core checkout>] [--force]")}
  lastlight repo config validate     Check ./.lastlight/ offline, exactly as the server would ${chalk.dim("[--json]")}
                                     ${chalk.dim("Exits non-zero if anything would be rejected.")}
  lastlight repo config show <owner/repo>
                                     The effective post-bounds config + provenance from the server
                                     ${chalk.dim("[--refresh to bypass the server's 60s layer TTL] [--json]")}
  ${chalk.dim("Writes to <git repo root>/.lastlight — refuses outside a git repo. Only the layer on your")}
  ${chalk.dim("DEFAULT BRANCH is ever read (a PR head can never reconfigure the agent reviewing it).")}`,

  skills: `
${chalk.bold("Skills")} (host-local — install the Last Light Claude Code skills)
  lastlight skills install           Install the skills into a local Claude Code
                                     [--scope user|project] [--local] [--no-marketplace]
                                     ${chalk.dim("(installs from the nearform/lastlight marketplace so skills auto-update; --local uses the bundled copy)")}
  lastlight skills list              List bundled skills + where they're installed
  lastlight skills uninstall         Remove the installed skills [--scope user|project]`,

  facts: `
${chalk.bold("Facts")} (host-local — deterministic program analysis of a diff)
  lastlight facts <extractor> --repo <dir> --base <ref> [--head <ref>] [--out <file>]
  ${chalk.dim("extractors: facts · contracts · constants · deps · patterns · coverage · all · toolchain")}
  ${chalk.dim("Also installed as the `lastlight-facts` bin, which is what a review phase spawns.")}
  ${chalk.dim("Exit 0 = trustworthy · 2 = could not run · 3 = degraded (see the document's degraded[]).")}
  ${chalk.dim("--never-fail writes a coverage:\"none\" envelope and returns 0 — for workflow phases.")}
  ${chalk.dim("Full flag list: `lastlight-facts` with no arguments.")}`,

  oauth: `
${chalk.bold("OAuth")} (host-local — subscription logins for the model provider)
  lastlight oauth list               List OAuth providers + which are logged in
  lastlight oauth login [provider]   Log in via ChatGPT/Codex, Claude Pro, or Copilot
  lastlight oauth status             Show the credential store + token expiry
  lastlight oauth test <provider>    Verify a stored login still refreshes
  lastlight oauth logout [provider]  Remove one (or all) stored logins
                                     Writes auth.json under $STATE_DIR; restart the agent after.`,

  jira: `
${chalk.bold("Jira")} (host-local — runs inside the agent container)
  lastlight jira webhook status        Report webhook drift against config (no writes)
  lastlight jira webhook sync [--yes]  Show the changes, then reconcile the admin
                                       webhook to match config once confirmed

sync asks before writing; --yes skips the question (needed in a script: with no
terminal it refuses). It always sets the webhook's secret from JIRA_WEBHOOK_SECRET:
Jira never shows the current one, so it can't be compared, and status doesn't
count that as drift.

Which webhook: the one at ${chalk.bold("jira.webhook.url")} — the url is its whole identity.
sync manages only that one (adopting a webhook made by hand at that url) and
never touches a webhook at any other url. jira.webhook.name is only what a NEW webhook is called; a rename in Jira is
left alone. Make it distinctive (e.g. lastlight:<deployment>): status flags other
webhooks with the same name. Changing the url creates a new webhook and leaves
the old one delivering: delete it in Jira yourself (status can't always tell it
was yours — it flags one that still has the configured name).

Webhook management needs a ${chalk.bold("Jira-admin")} account, which the deployment never
stores. Supply a classic admin token at invocation — it's forwarded into the
container by name, never stored. Read the token without echoing it, so it stays
out of your shell history:
  export JIRA_ADMIN_EMAIL=admin@acme.com
  printf 'Jira admin token: '; read -rs JIRA_ADMIN_TOKEN; echo
  export JIRA_ADMIN_TOKEN
  lastlight jira webhook sync
  unset JIRA_ADMIN_TOKEN

On the deploy host, become the service user FIRST (sudo -u lastlight -i) and run
these inside that shell — sudo -i starts a clean environment, so anything
exported before it never reaches lastlight.

No admin? Register the webhook in the Jira UI (System → Webhooks) instead.`,
};
// The seven trigger commands get a topic each, built from the same tables the
// dispatcher validates against. Without an entry here `lastlight review help`
// fell through to `cmdSkill`, where "help" became a target and fired a real
// workflow dispatch (issue #361).
for (const name of Object.keys(SKILL_MAP)) {
  const claimLine = TAKES_CLAIM.has(name)
    ? `\n  ${chalk.dim('The text after `--` is passed to the agent as the claim / steps to follow.')}`
    : "";
  const scanLine = REPO_LEVEL_ONLY.has(name)
    ? ""
    : `\n  ${chalk.dim("Omit #N to scan the whole repo; a full github.com URL works too.")}`;
  HELP_TOPICS[name] = `
${chalk.bold(name)} (${TRIGGER_BLURB[name]})
  ${triggerUsage(name)}${scanLine}${claimLine}`;
}

// `build` dispatches through its own route (`cmdBuild`, not `cmdSkill`), so it
// needs its own topic too: without one `lastlight build help` parsed "help" as
// an issue reference.
HELP_TOPICS.build = `
${chalk.bold("build")} (run the FULL build cycle: architect → executor → reviewer → PR)
  lastlight build <owner/repo#N | github issue url>
  ${chalk.dim("Pauses at the workflow's approval gates; approve from the dashboard, GitHub or Slack.")}`;

// Aliases so `<alias> help` resolves to the same topic as the primary command.
HELP_TOPICS.workflows = HELP_TOPICS.workflow;
HELP_TOPICS.sessions = HELP_TOPICS.session;
HELP_TOPICS.log = HELP_TOPICS.logs;
HELP_TOPICS.crons = HELP_TOPICS.cron;
HELP_TOPICS.auth = HELP_TOPICS.oauth;
HELP_TOPICS.login = `
${chalk.bold("Servers")} — the CLI remembers every instance you log in to; one is current.
  lastlight login [url]             Sign in (browser) and make it current. Other servers are kept.
  lastlight login <url> --password  Headless: sign in with the admin password
  lastlight use                     Pick the server to use from a list (or list them, * = current)
  lastlight use <server>            Switch: a URL, its host, or any part of the host only one has
                                    (e.g. lastlight use drizby)
  lastlight logout [server]         Forget a server's token (default: the current one)
  lastlight status                  The current server: health and token
  lastlight auth revoke-all         Sign EVERY session on the server out, yours included

  ${chalk.dim("A saved session renews itself while you use it, for up to 30 days; then sign in again.")}
  ${chalk.dim("One command against another server, without switching: --url <server> (brings its saved token).")}
  ${chalk.dim("Or for a shell: LASTLIGHT_URL=<server>. --token / LASTLIGHT_TOKEN override the token (never renewed; lasts 12 h).")}`;
HELP_TOPICS.use = HELP_TOPICS.login;
HELP_TOPICS.logout = HELP_TOPICS.login;

const HELP = `
${chalk.bold("Last Light CLI")} ${chalk.dim("v" + cliVersion())}

${chalk.bold("Auth")}
  lastlight login [url] / logout / status      Authenticate, forget, or inspect the instance
  lastlight use [server]                        Switch servers; with none named, pick from a list on a terminal (else list them)
  lastlight auth revoke-all                     Sign every session on the server out (yours too)

${chalk.bold("Chat")}
  lastlight chat [message]                      Chat with the bot (REPL if no message)

${chalk.bold("Trigger")} (run work on a repo)
  lastlight <github-url|owner/repo#N>           Triage that issue (default — cheap)
  lastlight build <ref>                         Run the FULL build cycle (architect→PR)
  lastlight triage|review <owner/repo[#N]>      Triage/review a whole repo (scan) or one issue/PR
  lastlight verify|qa-test <owner/repo#N>       Test a claim / drive a flow → pass/fail
  lastlight health|security <owner/repo>        Weekly health report / security review
  lastlight pr retry <owner/repo#N> [reason]    Have another go at a PR the bot stopped on

${chalk.bold("Debug")} (read the running instance)   ${chalk.dim("→ lastlight <cmd> help")}
  workflow · session · logs · approvals · stats · cron · activity · mcp

${chalk.bold("Server")} (host-local docker stack)   ${chalk.dim("→ lastlight server help")}
  setup · build · list · logs · start · stop · restart · update · status

${chalk.bold("Overlay / host-local")}   ${chalk.dim("→ lastlight <cmd> help")}
  fork · skills · oauth · jira

${chalk.bold("Repo")} (your code repo's own .lastlight/ layer)   ${chalk.dim("→ lastlight repo help")}
  repo fork · repo config validate · repo config show

${chalk.bold("Analysis")} (host-local — deterministic facts about a diff)   ${chalk.dim("→ lastlight facts help")}
  lastlight facts <all|facts|contracts|constants|deps|patterns|coverage> --repo <dir> --base <ref>

${chalk.bold("Other")}
  lastlight setup                               First-run wizard — client (login) or server (stack)
  lastlight version                             Print the CLI version (also --version / -v)

${chalk.dim("Global flags: --json (machine output), --url <u>, --token <t>.  Command detail: lastlight <command> help")}
${chalk.dim("Target resolves from --url/--token, then LASTLIGHT_URL/LASTLIGHT_TOKEN, then the current server (lastlight use), then " + DEFAULT_URL + ".")}
`;

// ── browser-handoff login ────────────────────────────────────────────────────

async function cmdLogin(): Promise<void> {
  const saved = loadConfig();
  let url = positionals[1]; // positionals[0] is the "login" command itself
  if (url) {
    // `login drizby` signs in again to a remembered server.
    try {
      url = matchServer(listServers().servers.map((s) => s.url), url).url;
    } catch (err) {
      die((err as Error).message);
    }
  } else {
    const answer = await p.text({
      message: "Last Light instance URL",
      placeholder: saved?.url ?? "https://lastlight.example.com",
      initialValue: saved?.url ?? "",
      validate: (v) => (v && /^https?:\/\//.test(v) ? undefined : "Enter a URL starting with http(s)://"),
    });
    if (p.isCancel(answer)) { p.cancel("Login cancelled."); process.exit(1); }
    url = answer;
  }
  try {
    url = normalizeServerUrl(url);
  } catch (err) {
    die((err as Error).message);
  }

  // Password fallback: headless / no browser.
  if (flags.password === true || flags["no-browser"] === true) {
    const pw = await p.password({ message: `Admin password for ${url}` });
    if (p.isCancel(pw)) { p.cancel("Login cancelled."); process.exit(1); }
    const res = await fetch(`${url}/admin/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pw }),
    });
    if (!res.ok) die(`Login failed (${res.status}).`);
    const { token } = (await res.json()) as { token: string };
    saveConfig({ url, token });
    console.log(chalk.green(`✓ Logged in to ${url}`) + chalk.dim(" (now current; renewed while you use it, up to 30 days)"));
    hintOtherServers();
    return;
  }

  // Browser handoff: spin up a loopback listener, open the dashboard with a
  // cli_callback pointing back here, and wait for the dashboard to redirect a
  // one-time code to /callback once the user authenticates (any method). The
  // code is redeemed with `state` (it was bound to it) for the token by POST,
  // so the token itself never rides a URL.
  const state = crypto.randomBytes(16).toString("hex");
  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const gotState = reqUrl.searchParams.get("state");
      const gotCode = reqUrl.searchParams.get("code");
      // `Connection: close` so the browser's keep-alive socket doesn't keep
      // Node's event loop alive after server.close() — otherwise login hangs.
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      if (gotState !== state || !gotCode) {
        res.end("<html><body><h2>Login failed</h2><p>Invalid state — you can close this tab.</p></body></html>");
        server.close();
        reject(new Error("state mismatch or missing login code"));
        return;
      }
      res.end("<html><body><h2>✓ Logged in</h2><p>You can close this tab and return to the terminal.</p></body></html>");
      server.close();
      resolve(gotCode);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const callback = `http://127.0.0.1:${port}/callback`;
      const loginUrl = `${url}/admin/?cli_callback=${encodeURIComponent(callback)}&cli_state=${state}`;
      console.log(`Opening browser to authenticate…`);
      console.log(chalk.dim(`  If it doesn't open, visit:\n  ${loginUrl}`));
      openBrowser(loginUrl);
    });
    setTimeout(() => {
      server.close();
      reject(new Error("timed out waiting for browser login (2 min)"));
    }, 120_000).unref();
  });

  let token: string;
  try {
    token = await exchangeLoginCode(url, code, state);
  } catch (err) {
    die((err as Error).message);
  }

  // Defend against a stale dashboard handing back an already-dead token: refuse
  // to persist it rather than saving a credential that 401s on first use.
  if (tokenIsExpired(token)) {
    die(
      "The dashboard handed back an already-expired token (its dashboard build may be stale). " +
        "Try `lastlight login <url> --password`, or update the instance.",
    );
  }

  saveConfig({ url, token });
  console.log(chalk.green(`✓ Logged in to ${url}`) + chalk.dim(" (now current; renewed while you use it, up to 30 days)"));
  hintOtherServers();
  // The loopback server's keep-alive socket can keep the event loop alive even
  // after server.close(); exit explicitly now that the token is saved.
  process.exit(0);
}

/** After a login: say how to get back to the other servers, if there are any. */
function hintOtherServers(): void {
  const others = listServers().servers.filter((s) => !s.current);
  if (others.length > 0) {
    console.log(chalk.dim(`  Also signed in to ${others.map((s) => s.url).join(", ")} — switch with: lastlight use <server>`));
  }
}

// ── servers ──────────────────────────────────────────────────────────────────

/** Where `--url` / `LASTLIGHT_URL` send commands instead of the current server, if anywhere. */
function overrideNote(): string | null {
  if (typeof flags.url === "string") return `--url is set: this command uses ${target().url}`;
  if (process.env.LASTLIGHT_URL) return `LASTLIGHT_URL is set: commands use ${target().url}`;
  return null;
}

/**
 * `lastlight use [server]` — switch the current server. With none named: on a
 * terminal, signed in to more than one, pick from a list; otherwise (piped,
 * `--json`, or just one server) list them.
 */
async function cmdUse(): Promise<void> {
  let name = positionals[1];
  if (name === undefined) {
    const { current, servers } = listServers();
    if (JSON_OUT) {
      out("", { current: current ?? null, servers });
      return;
    }
    if (servers.length === 0) {
      console.log("Not signed in to any server — run: lastlight login <url>");
      return;
    }
    if (servers.length > 1 && process.stdout.isTTY && process.stdin.isTTY) {
      const { initialValue, options } = serverPickerOptions(servers, age);
      const choice = await p.select({ message: "Use which server?", options, ...(initialValue ? { initialValue } : {}) });
      if (p.isCancel(choice)) {
        p.cancel("Unchanged.");
        return;
      }
      name = choice as string;
    }
  }
  if (name === undefined) {
    const { current, servers } = listServers();
    const width = Math.max(...servers.map((s) => s.url.length));
    for (const s of servers) {
      const line = `${s.current ? "*" : " "} ${s.url.padEnd(width)}  ${chalk.dim(s.savedAt ? `saved ${age(s.savedAt)}` : "")}`;
      console.log(s.current ? chalk.bold(line) : line);
    }
    console.log(chalk.dim(current ? "* = current. Switch with: lastlight use <server>" : "None is current. Pick one with: lastlight use <server>"));
    const note = overrideNote();
    if (note) console.log(chalk.yellow(note));
    return;
  }
  let url: string;
  try {
    url = useServer(name);
  } catch (err) {
    die((err as Error).message);
  }
  if (JSON_OUT) {
    out("", { current: url });
    return;
  }
  console.log(chalk.green(`✓ Now using ${url}`));
  const note = overrideNote();
  if (note) console.log(chalk.yellow(note));
}

/** `lastlight logout [server]` — forget one server's token (default: the current one's). */
function cmdLogout(): void {
  let url: string | null;
  try {
    url = forgetServer(positionals[1]);
  } catch (err) {
    die((err as Error).message);
  }
  if (!url) {
    console.log(positionals[1] ? `Not signed in to ${positionals[1]}.` : "Not signed in to any server.");
    return;
  }
  console.log(chalk.green(`✓ Logged out of ${url}`));
  const { current, servers } = listServers();
  if (!current && servers.length > 0) {
    console.log(chalk.dim(`  Still signed in to ${servers.map((s) => s.url).join(", ")} — pick one with: lastlight use <server>`));
  }
}

// ── status ───────────────────────────────────────────────────────────────────

async function cmdStatus(): Promise<void> {
  const t = target();
  const { servers } = listServers();
  const saved = servers.find((s) => s.url === t.url);
  let health: unknown = null;
  let server: ServerHealth = { kind: "unreachable" };
  try {
    const res = await fetch(`${t.url}/health`);
    // The body on a 503 too: a degraded server answers with why.
    health = await res.json().catch(() => null);
    server = serverHealth(res, health);
  } catch {
    server = serverHealth(null, null);
  }
  const healthOk = server.kind === "healthy";
  let authMethods: unknown = null;
  try {
    const res = await fetch(`${t.url}/admin/api/auth-required`);
    if (res.ok) authMethods = await res.json();
  } catch { /* ignore */ }

  // Probe token validity against an authed endpoint.
  let tokenValid: boolean | null = null;
  if (t.token) {
    try {
      const res = await fetch(`${t.url}/admin/api/stats`, { headers: authHeaders(t.token) });
      tokenValid = res.status !== 401;
    } catch { tokenValid = null; }
  }

  if (JSON_OUT) {
    out("", { url: t.url, tokenPresent: Boolean(t.token), tokenValid, healthOk, serverState: server.kind, health, authMethods, savedAt: saved?.savedAt, servers: servers.length });
    return;
  }
  console.log(`${chalk.bold("Instance")}   ${t.url}`);
  console.log(`${chalk.bold("Server")}     ${renderServerHealth(server)}`);
  console.log(`${chalk.bold("Token")}      ${
    !t.token ? chalk.yellow("none — run: lastlight login")
    : tokenValid === false ? chalk.red("expired/invalid — run: lastlight login")
    : tokenValid === true ? chalk.green("valid")
    : chalk.dim("present (unverified)")
  }`);
  if (saved?.savedAt) console.log(`${chalk.bold("Saved")}      ${age(saved.savedAt)}`);
  if (servers.length > 1) {
    console.log(`${chalk.bold("Servers")}    ${servers.length} signed in ${chalk.dim("— list or switch: lastlight use")}`);
  }
  const auth = authStatus(authMethods);
  if (auth) console.log(`${chalk.bold("Auth")}       ${renderAuthStatus(auth)}`);
}

// ── debug: workflows ──────────────────────────────────────────────────────────

/** Interactive picker over the recent workflow runs (used when `log` has no id). */
async function pickWorkflowRun(): Promise<string> {
  if (!process.stdout.isTTY || JSON_OUT) die("Usage: lastlight workflow log <id> [--follow]");
  const data = await apiGet(`/admin/api/workflow-runs?limit=${num(flags.limit, 20)}`);
  const runs = data.workflowRuns as any[];
  if (runs.length === 0) die("No workflow runs found.");
  const choice = await p.select({
    message: "Select a workflow run",
    options: runs.map((r) => ({
      value: r.id as string,
      label: `${r.workflowName}  ${r.status}`,
      hint: `${r.repo ?? ""} · ${age(r.startedAt)} · ${String(r.id).slice(0, 8)}`,
    })),
  });
  if (p.isCancel(choice)) { p.cancel("Cancelled."); process.exit(1); }
  return choice as string;
}

async function cmdWorkflow(): Promise<void> {
  const sub = positionals[1] ?? "list";
  if (sub === "list") {
    const params = new URLSearchParams();
    params.set("limit", String(num(flags.limit, 20)));
    if (typeof flags.status === "string") params.set("status", flags.status);
    if (typeof flags.workflow === "string") params.set("workflow", flags.workflow);
    const data = await apiGet(`/admin/api/workflow-runs?${params}`);
    if (JSON_OUT) return out("", data);
    const rows = (data.workflowRuns as any[]).map((r) => ({
      id: r.id,
      workflow: r.workflowName,
      status: colorStatus(r.status),
      phase: r.currentPhase ?? "",
      repo: r.repo ?? "",
      started: age(r.startedAt),
    }));
    console.log(table(rows, [
      { key: "id", header: "ID" },
      { key: "workflow", header: "WORKFLOW" },
      { key: "status", header: "STATUS" },
      { key: "phase", header: "PHASE" },
      { key: "repo", header: "REPO" },
      { key: "started", header: "STARTED" },
    ]));
    console.log(chalk.dim(`\n${data.total} total. Detail: lastlight workflow log <id>`));
    return;
  }
  if (sub === "log") {
    const id = positionals[2] ?? (await pickWorkflowRun());
    const [runData, execData] = await Promise.all([
      apiGet(`/admin/api/workflow-runs/${id}`),
      apiGet(`/admin/api/workflow-runs/${id}/executions`),
    ]);
    const run = runData.workflowRun;
    const execs = execData.executions as any[];
    if (JSON_OUT) return out("", { workflowRun: run, executions: execs });
    console.log(`${chalk.bold(run.workflowName)} ${chalk.dim(run.id)}`);
    console.log(`status ${colorStatus(run.status)}   phase ${run.currentPhase}   repo ${run.repo ?? "-"}   started ${age(run.startedAt)}`);
    console.log("");
    const rows = execs.map((e) => ({
      ok: execMark(e.success, e.stopReason),
      phase: (e.skill ?? "").replace(`${run.workflowName}:`, ""),
      dur: e.durationMs ? `${Math.round(e.durationMs / 1000)}s` : "",
      session: e.sessionId ?? "",
      error: e.error ? chalk.red(String(e.error).slice(0, 60)) : "",
    }));
    console.log(table(rows, [
      { key: "ok", header: "" },
      { key: "phase", header: "PHASE" },
      { key: "dur", header: "DUR" },
      { key: "session", header: "SESSION" },
      { key: "error", header: "ERROR" },
    ]));
    if (flags.follow) {
      const last = [...execs].reverse().find((e) => e.sessionId);
      if (!last) { console.log(chalk.dim("\n(no session to follow yet)")); return; }
      console.log(chalk.dim(`\nFollowing session ${last.sessionId} … (Ctrl-C to stop)\n`));
      await followSession(last.sessionId);
    }
    return;
  }
  if (sub === "retry") {
    const id = positionals[2];
    if (!id) die("Usage: lastlight workflow retry <id>");
    // Retries a FAILED or cancelled run. A durable run is retried as a NEW run
    // from the same input, whose id the server returns. A non-failed run is a
    // 400; a run from the retired YAML engine a 409 (start it again instead).
    const data = (await apiPost(`/admin/api/workflow-runs/${id}/retry`, {})) as { runId?: string } | undefined;
    out(chalk.green(data?.runId && data.runId !== id ? `✓ retrying ${id} as ${data.runId}` : `✓ retrying ${id}`), data);
    return;
  }
  if (sub === "graph") return cmdWorkflowGraph();
  die("Usage: lastlight workflow list|log|retry|graph");
}

// ── debug: sessions ───────────────────────────────────────────────────────────

async function followSession(id: string): Promise<void> {
  const t = target();
  await followSSE(`${t.url}/admin/api/sessions/${id}/stream`, t.token, (data) => {
    try {
      const lines = renderMessage(JSON.parse(data));
      if (lines.length) console.log(lines.join("\n"));
    } catch {
      console.log(data);
    }
  });
}

/** Interactive picker over the recent sessions (used when `log` has no id). */
async function pickSession(): Promise<string> {
  if (!process.stdout.isTTY || JSON_OUT) die("Usage: lastlight session log <id> [--follow] [--since n]");
  const data = await apiGet(`/admin/api/sessions?limit=${num(flags.limit, 30)}`);
  const sessions = data.sessions as any[];
  if (sessions.length === 0) die("No sessions found.");
  const choice = await p.select({
    message: "Select a session",
    options: sessions.map((s) => ({
      value: s.id as string,
      label: `${s.sessionType ?? "agent"}${s.live ? " ●" : ""}`,
      hint: `${s.message_count ?? 0} msgs · ${age(s.last_message_at ?? s.started_at)} · ${s.id}`,
    })),
  });
  if (p.isCancel(choice)) { p.cancel("Cancelled."); process.exit(1); }
  return choice as string;
}

async function cmdSession(): Promise<void> {
  const sub = positionals[1] ?? "list";
  if (sub === "list") {
    const data = await apiGet(`/admin/api/sessions?limit=${num(flags.limit, 30)}`);
    if (JSON_OUT) return out("", data);
    const rows = (data.sessions as any[]).map((s) => ({
      id: s.id,
      type: s.sessionType ?? "",
      model: s.model ?? "",
      msgs: String(s.message_count ?? 0),
      live: s.live ? chalk.green("●") : "",
      last: age(s.last_message_at ?? s.started_at),
    }));
    console.log(table(rows, [
      { key: "id", header: "ID" },
      { key: "type", header: "TYPE" },
      { key: "model", header: "MODEL" },
      { key: "msgs", header: "MSGS" },
      { key: "live", header: "LIVE" },
      { key: "last", header: "LAST" },
    ]));
    console.log(chalk.dim(`\n${data.liveCount ?? 0} live. Detail: lastlight session log <id>`));
    return;
  }
  if (sub === "log") {
    const id = positionals[2] ?? (await pickSession());
    const since = num(flags.since, -1);
    const data = await apiGet(`/admin/api/sessions/${id}/messages?since=${since}`);
    if (JSON_OUT && !flags.follow) return out("", data);
    if (!JSON_OUT) {
      const lines = flags.full === true
        ? renderRaw(data.messages as any[])
        : renderTimeline(data.messages as any[]);
      if (lines.length) console.log(lines.join("\n"));
    }
    if (flags.follow) {
      console.log(chalk.dim(`\nFollowing ${id} … (Ctrl-C to stop)\n`));
      await followSession(id);
    }
    return;
  }
  die("Usage: lastlight session list|log");
}

// ── debug: logs search ────────────────────────────────────────────────────────

async function cmdLogsSearch(query: string | undefined): Promise<void> {
  if (!query) die('Usage: lastlight logs search "<text>" [--scope errors|messages|all]');
  const params = new URLSearchParams();
  params.set("q", query);
  params.set("scope", typeof flags.scope === "string" ? flags.scope : "errors");
  params.set("limit", String(num(flags.limit, 50)));
  const data = await apiGet(`/admin/api/log-search?${params}`);
  if (JSON_OUT) return out("", data);
  const results = data.results as any[];
  if (results.length === 0) { console.log(chalk.dim("(no matches)")); return; }
  for (const r of results) {
    if (r.source === "error") {
      console.log(`${checkmark(r.success)} ${chalk.dim(age(r.startedAt))} ${chalk.bold(r.skill)} ${r.repo ?? ""} ${chalk.dim(r.sessionId ?? "")}`);
      console.log(`   ${chalk.red(String(r.snippet).slice(0, 200))}`);
    } else {
      console.log(`${chalk.magenta("msg")} ${chalk.dim(r.sessionId)}#${r.messageIndex} ${chalk.dim(r.role ?? "")}`);
      console.log(`   ${String(r.snippet).slice(0, 200)}`);
    }
  }
}

// ── debug: approvals + stats ────────────────────────────────────────────────

/** Interactive picker over pending approvals (used when approve/reject has no id). */
async function pickApproval(): Promise<string> {
  if (!process.stdout.isTTY || JSON_OUT) die("Usage: lastlight approvals approve|reject <id> [--reason \"...\"]");
  const data = await apiGet(`/admin/api/approvals`);
  const approvals = data.approvals as any[];
  if (approvals.length === 0) die("No pending approvals.");
  const choice = await p.select({
    message: "Select an approval",
    options: approvals.map((a) => ({
      value: a.id as string,
      label: `${a.gate}  ${String(a.summary ?? "").slice(0, 50)}`,
      hint: `${a.workflowRunId} · ${age(a.createdAt)}`,
    })),
  });
  if (p.isCancel(choice)) { p.cancel("Cancelled."); process.exit(1); }
  return choice as string;
}

async function cmdApprovals(): Promise<void> {
  const sub = positionals[1] ?? "list";
  if (sub === "list") {
    const data = await apiGet(`/admin/api/approvals`);
    if (JSON_OUT) return out("", data);
    const rows = (data.approvals as any[]).map((a) => ({
      id: a.id,
      gate: a.gate,
      kind: a.kind,
      run: a.workflowRunId,
      summary: String(a.summary ?? "").slice(0, 50),
      age: age(a.createdAt),
    }));
    console.log(table(rows, [
      { key: "id", header: "ID" },
      { key: "gate", header: "GATE" },
      { key: "kind", header: "KIND" },
      { key: "run", header: "RUN" },
      { key: "summary", header: "SUMMARY" },
      { key: "age", header: "AGE" },
    ]));
    return;
  }
  if (sub === "approve" || sub === "reject") {
    const id = positionals[2] ?? (await pickApproval());
    const decision = sub === "approve" ? "approved" : "rejected";
    const data = await apiPost(`/admin/api/approvals/${id}/respond`, {
      decision,
      reason: typeof flags.reason === "string" ? flags.reason : undefined,
    });
    out(chalk.green(`✓ ${decision} ${id}`), data);
    return;
  }
  die("Usage: lastlight approvals list|approve|reject");
}

async function cmdStats(): Promise<void> {
  if (flags.daily !== undefined) {
    const data = await apiGet(`/admin/api/stats/daily?days=${num(flags.daily, 30)}`);
    if (JSON_OUT) return out("", data);
    const rows = (data.daily as any[]).map((d) => ({
      date: d.date,
      execs: String(d.executions),
      ok: String(d.succeeded),
      // Neither a pass nor a fail — see `execMark` in cli-format.ts for the
      // per-row equivalent. `skip` is a cascade skip (the phase never ran),
      // `defer` is a k8s ResourceQuota rejection that requeued (issue #325).
      skip: d.skipped ? chalk.dim(String(d.skipped)) : "0",
      defer: d.deferred ? chalk.yellow(String(d.deferred)) : "0",
      fail: d.failed ? chalk.red(String(d.failed)) : "0",
      tokens: String(d.totalTokens ?? 0),
      cost: `$${(d.costUsd ?? 0).toFixed(2)}`,
    }));
    console.log(table(rows, [
      { key: "date", header: "DATE" }, { key: "execs", header: "EXECS" },
      { key: "ok", header: "OK" }, { key: "skip", header: "SKIP" },
      { key: "defer", header: "DEFER" }, { key: "fail", header: "FAIL" },
      { key: "tokens", header: "TOKENS" }, { key: "cost", header: "COST" },
    ]));
    return;
  }
  if (flags.hourly !== undefined) {
    const data = await apiGet(`/admin/api/stats/hourly?hours=${num(flags.hourly, 24)}`);
    return out("", data);
  }
  const data = await apiGet(`/admin/api/stats`);
  if (JSON_OUT) return out("", data);
  console.log(`${chalk.bold("Total executions")}  ${data.total_executions}`);
  console.log(`${chalk.bold("Today")}             ${data.today_count}`);
  console.log(`${chalk.bold("Running")}           ${data.running}`);
  const bySkill = data.by_skill as Record<
    string,
    { count: number; succeeded: number; skipped: number; deferred: number; failed: number }
  >;
  const rows = Object.entries(bySkill).map(([skill, v]) => ({
    skill,
    count: String(v.count),
    ok: chalk.green(String(v.succeeded)),
    skip: v.skipped ? chalk.dim(String(v.skipped)) : "0",
    defer: v.deferred ? chalk.yellow(String(v.deferred)) : "0",
    fail: v.failed ? chalk.red(String(v.failed)) : "0",
  }));
  console.log("");
  console.log(table(rows, [
    { key: "skill", header: "SKILL" }, { key: "count", header: "RUNS" },
    { key: "ok", header: "OK" }, { key: "skip", header: "SKIP" },
    { key: "defer", header: "DEFER" }, { key: "fail", header: "FAIL" },
  ]));
}

// ── debug: crons ──────────────────────────────────────────────────────────────

/** Interactive picker over the crons (used when trigger/enable/disable has no name). */
async function pickCron(action: string): Promise<string> {
  if (!process.stdout.isTTY || JSON_OUT) die(`Usage: lastlight cron ${action} <name>`);
  const data = await apiGet(`/admin/api/crons`);
  const crons = data.crons as any[];
  if (crons.length === 0) die("No crons registered.");
  const choice = await p.select({
    message: `Select a cron to ${action}`,
    options: crons.map((c) => ({
      value: c.name as string,
      label: `${c.name}${c.enabled ? "" : chalk.dim(" (disabled)")}`,
      hint: `${c.workflow} · ${c.schedule} · next ${age(c.nextRun)}`,
    })),
  });
  if (p.isCancel(choice)) { p.cancel("Cancelled."); process.exit(1); }
  return choice as string;
}

async function cmdCron(): Promise<void> {
  const sub = positionals[1] ?? "list";
  if (sub === "list") {
    const data = await apiGet(`/admin/api/crons`);
    if (JSON_OUT) return out("", data);
    const crons = data.crons as any[];
    const rows = crons.map((c) => ({
      name: c.name,
      workflow: c.workflow,
      // A trailing * flags a schedule override (default in the OVERRIDE hint).
      schedule: c.override ? `${c.schedule} *` : c.schedule,
      enabled: checkmark(c.enabled),
      next: c.registered ? age(c.nextRun) : chalk.dim("—"),
      last: c.lastRun ? age(c.lastRun) : chalk.dim("never"),
      status: colorStatus(c.lastStatus),
      fails: c.recentFailures > 0 ? chalk.red(String(c.recentFailures)) : "0",
    }));
    console.log(table(rows, [
      { key: "name", header: "NAME" },
      { key: "workflow", header: "WORKFLOW" },
      { key: "schedule", header: "SCHEDULE" },
      { key: "enabled", header: "ON" },
      { key: "next", header: "NEXT" },
      { key: "last", header: "LAST" },
      { key: "status", header: "STATUS" },
      { key: "fails", header: "FAILS" },
    ]));
    console.log(chalk.dim(`\n${crons.length} crons. * = schedule override. Run one now: lastlight cron trigger <name>`));
    return;
  }
  if (sub === "trigger" || sub === "run") {
    const name = positionals[2] ?? (await pickCron("trigger"));
    // Fire-and-forget on the server — a cron fans out one run per repo/PR.
    const data = await apiPost(`/admin/api/crons/${name}/trigger`, {});
    out(chalk.green(`✓ triggered ${name} (${data.workflow}) — watch: lastlight workflow list`), data);
    return;
  }
  if (sub === "enable" || sub === "disable") {
    const name = positionals[2] ?? (await pickCron(sub));
    const desired = sub === "enable";
    // The server endpoint is a flip; read the current state and only toggle when
    // it differs so `enable`/`disable` are idempotent.
    const data = await apiGet(`/admin/api/crons`);
    const cron = (data.crons as any[]).find((c) => c.name === name);
    if (!cron) die(`cron not found: ${name}`);
    if (cron.enabled === desired) {
      out(chalk.dim(`${name} already ${sub}d`), { name, enabled: cron.enabled });
      return;
    }
    const res = await apiPost(`/admin/api/crons/${name}/toggle`, {});
    out(chalk.green(`✓ ${res.enabled ? "enabled" : "disabled"} ${name}`), res);
    return;
  }
  die("Usage: lastlight cron list|trigger <name>|enable <name>|disable <name>");
}

// ── debug: server logs ────────────────────────────────────────────────────────

/** Interactive picker over the lastlight-* containers (used when `logs` has no
 *  container). Returns undefined when non-interactive so the server defaults to
 *  the agent. */
async function pickServerContainer(): Promise<string | undefined> {
  if (!process.stdout.isTTY || JSON_OUT) return undefined;
  const data = await apiGet(`/admin/api/server/containers`);
  const containers = data.containers as any[];
  if (containers.length === 0) return undefined;
  const choice = await p.select({
    message: "Select a container",
    options: containers.map((c) => ({
      value: c.name as string,
      label: c.service as string,
      hint: `${c.status} · ${c.name}`,
    })),
  });
  if (p.isCancel(choice)) { p.cancel("Cancelled."); process.exit(1); }
  return choice as string;
}

async function cmdServer(): Promise<void> {
  const sub = positionals[1];
  if (!sub || sub === "list" || sub === "containers") {
    const data = await apiGet(`/admin/api/server/containers`);
    if (JSON_OUT) return out("", data);
    const rows = (data.containers as any[]).map((c) => ({
      service: c.service,
      name: c.name,
      status: c.status,
      image: c.image,
    }));
    console.log(table(rows, [
      { key: "service", header: "SERVICE" },
      { key: "name", header: "CONTAINER" },
      { key: "status", header: "STATUS" },
      { key: "image", header: "IMAGE" },
    ]));
    console.log(chalk.dim(`\nLogs: lastlight server logs [service|container] [--tail n] [--since 10m] [--follow]`));
    return;
  }
  if (sub === "logs") {
    // optional; if omitted, prompt (or default to the agent server-side)
    const container = positionals[2] ?? (await pickServerContainer());
    const tail = num(flags.tail, 200);
    if (flags.follow) {
      const t = target();
      const u = new URL(`${t.url}/admin/api/server/logs/stream`);
      if (container) u.searchParams.set("container", container);
      u.searchParams.set("tail", String(tail));
      console.log(chalk.dim(`Following ${container ?? "agent"} logs … (Ctrl-C to stop)\n`));
      await followSSE(u.toString(), t.token, (line) => {
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === "object" && "error" in obj) { die(String(obj.error)); }
        } catch { /* normal log line */ }
        console.log(line);
      });
      return;
    }
    const params = new URLSearchParams();
    if (container) params.set("container", container);
    params.set("tail", String(tail));
    if (typeof flags.since === "string") params.set("since", flags.since);
    const data = await apiGet(`/admin/api/server/logs?${params}`);
    if (JSON_OUT) return out("", data);
    for (const line of data.lines as string[]) console.log(line);
    return;
  }

  // ── host-local lifecycle (run on the server, not over HTTP) ──────────────
  // setup | start | stop | restart | update | status operate on the working
  // directory (checkout + overlay) via git + docker compose. See cli-server.ts.
  if (sub === "setup" || sub === "build" || sub === "start" || sub === "stop" || sub === "restart" || sub === "update" || sub === "status" || sub === "db") {
    const home = typeof flags.home === "string" ? flags.home : undefined;
    const yes = flags.yes === true;
    const service = positionals[2];
    const srv = await import("./cli-server.js");
    switch (sub) {
      case "setup":   return srv.serverSetup({ home, yes, local: flags.local === true });
      case "build":   return srv.serverBuild({ home });
      case "start":   return srv.serverStart(service, { home });
      case "stop":    return srv.serverStop(service, { home });
      case "restart": return srv.serverRestart(service, { home });
      case "update":  return srv.serverUpdate({
        home, yes,
        core: !flags["no-core"],
        overlay: !flags["no-overlay"],
        build: !flags["no-build"],
        local: flags.local === true,
        prune: !flags["no-prune"],
        workflowCheck: !flags["skip-workflow-check"],
      });
      case "status": {
        const res = await srv.serverStatus({ home });
        if (JSON_OUT) out("", res);
        return;
      }
      // `db check | migrate` — the state-database tools, run inside the agent
      // image (the CLI has no edge to lastlight-core, which is where the
      // drivers and schemas live).
      case "db": return srv.serverDb(service, {
        home, yes,
        url: typeof flags.url === "string" ? flags.url : undefined,
        to: typeof flags.to === "string" ? flags.to : undefined,
        from: typeof flags.from === "string" ? flags.from : undefined,
        driver: typeof flags.driver === "string" ? flags.driver : undefined,
        batch: typeof flags.batch === "string" ? flags.batch : undefined,
        dryRun: flags["dry-run"] === true,
        truncate: flags.truncate === true,
        json: JSON_OUT,
      });
    }
  }

  die(
    "Usage:\n" +
      "  lastlight server list|logs [service|container] [--tail n] [--since dur] [--follow]\n" +
      "  lastlight server setup|build|start|stop|restart|update|status [service] [--home dir]\n" +
      "  lastlight server db check [--url <url>] | db migrate [--to <url>] [--dry-run] [--truncate]\n" +
      "    update flags: --no-core --no-overlay --no-build --no-prune --local --yes --skip-workflow-check\n" +
      "    (update pulls prebuilt images from GHCR by default; --local builds from source)",
  );
}

// ── chat ──────────────────────────────────────────────────────────────────────

async function sendChat(message: string, thread: string, user: string): Promise<void> {
  const data = await apiPost(`/api/chat`, { message, thread, user });
  if (JSON_OUT) return out("", data);
  console.log(`${chalk.cyan("assistant")} ${data.text ?? ""}`);
  if (data.turns || data.costUsd) {
    const cost = data.costUsd ? `, $${Number(data.costUsd).toFixed(4)}` : "";
    console.log(chalk.dim(`  (${data.turns ?? "?"} turns${cost})`));
  }
}

async function cmdChat(): Promise<void> {
  const user = typeof flags.user === "string" ? flags.user : "cli";
  const thread = crypto.randomUUID();
  const oneShot = positionals.slice(1).join(" ").trim();
  if (oneShot) {
    await sendChat(oneShot, thread, user);
    return;
  }
  // Interactive REPL — one stable thread for the whole session.
  const t = target();
  console.log(chalk.dim(`Chatting with ${t.url}  ·  thread ${thread.slice(0, 8)}  ·  type 'exit' to quit`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string) => new Promise<string>((res) => rl.question(q, res));
  try {
    for (;;) {
      const line = (await ask(chalk.green("› "))).trim();
      if (!line) continue;
      if (line === "exit" || line === "quit") break;
      try {
        await sendChat(line, thread, user);
      } catch (e) {
        console.error(chalk.red((e as Error).message));
      }
    }
  } finally {
    rl.close();
  }
}

// ── trigger commands (unchanged contract) ─────────────────────────────────────

function parseGitHubRef(input: string) {
  const urlMatch = input.match(/github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)/);
  if (urlMatch) {
    return { owner: urlMatch[1], repo: urlMatch[2], number: parseInt(urlMatch[4], 10), type: urlMatch[3] === "pull" ? "pr" : "issue" };
  }
  const shortMatch = input.match(/^([^/]+)\/([^#]+)#(\d+)$/);
  if (shortMatch) {
    return { owner: shortMatch[1], repo: shortMatch[2], number: parseInt(shortMatch[3], 10), type: "issue" };
  }
  return null;
}

async function cmdBuild(): Promise<void> {
  const ref = positionals[1];
  if (!ref) die("Usage: lastlight build <github-url> | <owner/repo#N>");
  const parsed = parseGitHubRef(ref);
  if (!parsed) die(`Could not parse GitHub reference: ${ref}`);
  const { owner, repo, number } = parsed;
  if (!JSON_OUT) console.log(`Triggering BUILD cycle for ${owner}/${repo}#${number}…`);
  const data = await apiPost(`/api/build`, { owner, repo, issueNumber: number });
  out(`Accepted: ${JSON.stringify(data)}`, data);
}

async function cmdSkill(name: string): Promise<void> {
  const target = positionals[1];
  const skill = SKILL_MAP[name];
  const repoLevelOnly = REPO_LEVEL_ONLY.has(name);
  // verify / qa-test / demo take a free-text argument after the target (claim,
  // steps, or demo notes) — accept it either as trailing positionals or as a
  // quoted `-- "<text>"` (the arg parser folds the latter into flags[""]).
  const takesClaim = TAKES_CLAIM.has(name);
  const claim = takesClaim
    ? (positionals.slice(2).join(" ") || (typeof flags[""] === "string" ? flags[""] : "")).trim()
    : "";
  if (!target) die(`Usage: ${triggerUsage(name)}`);
  // A help word is never a repository. `main` already routes `<cmd> help` and
  // `<cmd> --help` to the topic, so reaching here means an odd spelling — print
  // the same topic rather than dispatching it (issue #361: "help" used to sail
  // through as a repo-wide scan target and POST /api/run for real).
  if (HELP_WORDS.has(target.toLowerCase())) {
    console.log(HELP_TOPICS[name]);
    process.exit(0);
  }
  const parsed = repoLevelOnly ? null : parseGitHubRef(target);
  // Anything that is neither a parseable ref nor a bare `owner/repo` is a typo,
  // not a scan target. Dispatching it costs a real workflow run on the instance,
  // so fail here — before the network — the way `build` always has.
  if (!parsed && !OWNER_REPO_RE.test(target)) {
    die(
      `Not a repository: ${target}\n` +
        `Usage: ${triggerUsage(name)}` +
        (repoLevelOnly ? `\n${name} scans a whole repository — drop any #N.` : ""),
    );
  }
  // `pr-review` is PR-SCOPED (`pr_scoped: true` in its workflow YAML), and the
  // server resolves the `PrState` snapshot only when the dispatch context
  // carries `prNumber` **as a number**. `issueNumber` alone does not satisfy
  // that gate, so a CLI-triggered review used to run with no head SHA, no PR
  // title, no `{{ciSection}}` and no merge decision — the agent had to
  // rediscover the PR with `list_pull_requests` — and, once the review evidence
  // pipeline shipped, no `analysisEnabled` either, which made every analysis
  // phase skip as "trigger rule not satisfied" on a deployment that had turned
  // the pipeline ON.
  //
  // The webhook sets BOTH keys to the same value ("PRs are issues too"), so
  // mirror it rather than swapping: nothing that reads `issueNumber` changes.
  // `parsed.type` is only `"pr"` for a full `/pull/N` URL — the `owner/repo#N`
  // short form is always reported as an issue — so the command name has to be
  // the authority for `review`, not the ref shape.
  const prScoped = name === "review" || parsed?.type === "pr";
  let context: Record<string, unknown>;
  if (parsed) {
    context = { repo: `${parsed.owner}/${parsed.repo}`, issueNumber: parsed.number, sender: "cli" };
    if (prScoped) context.prNumber = parsed.number;
    if (claim) context.commentBody = claim;
    if (!JSON_OUT) console.log(`Triggering ${name} on ${parsed.owner}/${parsed.repo}#${parsed.number}…`);
  } else {
    // `repo`, singular — `/api/run` hands the context to `dispatchWorkflow`,
    // which requires it. `{ repos: [...] }` is the CRON fan-out shape, and only
    // `dispatchCronWorkflow` expands it (cron/fanout.ts); sent here it reaches
    // the plain dispatcher untranslated and every run dies with
    // "missing 'repo' in context" — after the endpoint has already returned 202.
    context = { repo: target, sender: "cli" };
    if (!JSON_OUT) console.log(`Triggering ${name} scan on ${target}…`);
  }
  const data = await apiPost(`/api/run`, { skill, context });
  out(`Accepted: ${JSON.stringify(data)}`, data);
}

async function cmdDefaultRef(ref: string): Promise<void> {
  const parsed = parseGitHubRef(ref);
  if (!parsed) {
    die(`Unknown command or reference: ${ref}\nRun \`lastlight --help\` for usage, or build with: lastlight build ${ref}`);
  }
  const { owner, repo, number, type } = parsed;
  const isPr = type === "pr";
  const skill = isPr ? "pr-review" : "issue-triage";
  if (!JSON_OUT) {
    console.log(`Triggering ${isPr ? "PR review" : "issue triage"} for ${owner}/${repo}#${number}…`);
    console.log(chalk.dim(`(For a full build cycle: lastlight build ${owner}/${repo}#${number})`));
  }
  const data = await apiPost(`/api/run`, {
    skill,
    context: { repo: `${owner}/${repo}`, ...(isPr ? { prNumber: number } : { issueNumber: number }), sender: "cli" },
  });
  out(`Accepted: ${JSON.stringify(data)}`, data);
}

// ── setup (client vs server) ───────────────────────────────────────────────

/**
 * `lastlight setup` — onboarding. First choice: is this machine a **client**
 * (the CLI just talks to a remote instance → login) or a **server** (it runs
 * the agent + docker stack → the full config wizard)? `--client` / `--server`
 * skip the prompt for non-interactive use.
 */
async function cmdSetup(): Promise<void> {
  let mode: "client" | "server" | undefined =
    flags.client === true ? "client" : flags.server === true ? "server" : undefined;
  if (!mode) {
    if (!process.stdin.isTTY) {
      die("setup must run interactively, or pass --client / --server.");
    }
    const choice = await p.select({
      message: "What are you setting up on this machine?",
      options: [
        { value: "client", label: "Client", hint: "this CLI talks to a remote Last Light instance" },
        { value: "server", label: "Server", hint: "this machine runs the agent + docker stack" },
      ],
    });
    if (p.isCancel(choice)) { p.cancel("Cancelled."); process.exit(1); }
    mode = choice as "client" | "server";
  }
  if (mode === "client") return cmdLogin();
  // Server: the full first-run config wizard (secrets, keys, managed repos).
  const { runSetup } = await import("./setup.js");
  await runSetup();
}

// ── workflow graph (host-local) ───────────────────────────────────────────────

/**
 * `lastlight workflow graph [overlayDir]` — extract the overlay workflows'
 * graphs into `<overlay>/workflow-graphs/` (src/workflow-graph-cli.ts). The
 * overlay is the argument, else cwd when it is one, else the server home's
 * `instance/`. Core's SOURCES (the helpers `lastlight-core/workflows` exports)
 * come from a core checkout (`--home`, else cwd / its parent / the server
 * home): the CLI bundles core's built-in assets, not its source, so with no
 * checkout the helpers' own steps are opaque in the graph.
 */
async function cmdWorkflowGraph(): Promise<void> {
  const home = typeof flags.home === "string" ? flags.home : undefined;
  const { findCoreCheckout, resolveForkTarget } = await import("./fork-cli.js");
  const { extractOverlayGraphs } = await import("./workflow-graph-cli.js");
  let overlay: string | undefined = positionals[2] ? path.resolve(positionals[2]) : undefined;
  if (!overlay) {
    try {
      overlay = resolveForkTarget({ home }).instanceDir;
    } catch (err) {
      die((err as Error).message);
    }
  }
  const coreRoot = findCoreCheckout(home);
  if (!coreRoot) console.error(chalk.yellow("No core checkout found (pass --home <core checkout>); helpers' steps will be opaque."));
  const { written, warnings } = await extractOverlayGraphs(overlay!, coreRoot);
  if (!written.length && !warnings.length) {
    console.log(chalk.dim(`No overlay workflows in ${overlay}/workflows.`));
    return;
  }
  for (const w of written) console.log(`${chalk.green("✓")} ${w}`);
  for (const w of warnings) console.log(chalk.yellow(`! ${w}`));
}

// ── fork (host-local) ──────────────────────────────────────────────────────

/**
 * `lastlight fork [target]` — copy a built-in workflow's TypeScript (with
 * `--with-assets`, its prompts + skills too) or the agent-context files
 * (soul.md and friends) into the deployment overlay so they can be edited
 * per-deployment. Host-local: operates on files
 * in the working dir (resolved via --home / LASTLIGHT_HOME / serverHome), not
 * over HTTP. See src/fork-cli.ts.
 */
async function cmdFork(): Promise<void> {
  const home = typeof flags.home === "string" ? flags.home : undefined;
  const { fork } = await import("./fork-cli.js");
  await fork(positionals.slice(1), {
    home,
    force: flags.force === true,
    withAssets: flags["with-assets"] === true,
    upstreamDiff: flags["upstream-diff"] === true,
  });
}

// ── repo (a managed repo's own .lastlight/ layer) ──────────────────────────

/**
 * `lastlight repo <fork|config> …` — the per-repo config layer (issue #180)
 * from the repo's side. `fork` + `config validate` are offline and operate on
 * `<git repo root>/.lastlight`; `config show` reads a connected server's admin
 * API, so `apiGet` is injected rather than reimplemented there. See
 * src/repo-cli.ts.
 */
async function cmdRepo(): Promise<void> {
  const { repoCommand } = await import("./repo-cli.js");
  const code = await repoCommand(positionals.slice(1), {
    home: typeof flags.home === "string" ? flags.home : undefined,
    force: flags.force === true,
    json: JSON_OUT,
    refresh: flags.refresh === true,
    dir: typeof flags.dir === "string" ? flags.dir : undefined,
    apiGet,
  }).catch((err: unknown) => die(err instanceof Error ? err.message : String(err)));
  if (code !== 0) process.exit(code);
}

// ── pr (thin client) ─────────────────────────────────────────────────────────

/**
 * `lastlight pr retry <owner/repo#N> [reason]` — tell the instance to have
 * another go at a pull request it stopped on. One POST; every guard (managed
 * repo, the hold label, the run lock, the budgets) is the server's, decided at
 * the same gate a webhook crosses. See src/pr-cli.ts.
 */
async function cmdActivity(): Promise<void> {
  const { activityCommand } = await import("./activity-cli.js");
  const code = await activityCommand(positionals.slice(1), {
    json: JSON_OUT,
    apiGet,
  }).catch((err: unknown) => die(err instanceof Error ? err.message : String(err)));
  if (code !== 0) process.exit(code);
}

async function cmdMcp(): Promise<void> {
  const { mcpCommand } = await import("./mcp-cli.js");
  const argv = [
    ...positionals.slice(1),
    ...(flags.paste === true ? ["--paste"] : []),
    ...(flags.public === true ? ["--public"] : []),
  ];
  const code = await mcpCommand(argv, {
    json: JSON_OUT,
    apiGet,
    apiRequest: apiRequestStatus,
    openBrowser: JSON_OUT ? undefined : openBrowser,
    prompt: (question) =>
      new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(question, (answer) => {
          rl.close();
          resolve(answer);
        });
      }),
  }).catch((err: unknown) => die(err instanceof Error ? err.message : String(err)));
  if (code !== 0) process.exit(code);
}

async function cmdPr(): Promise<void> {
  const { prCommand } = await import("./pr-cli.js");
  const code = await prCommand(positionals.slice(1), {
    json: JSON_OUT,
    apiPost: apiPostStatus,
  }).catch((err: unknown) => die(err instanceof Error ? err.message : String(err)));
  if (code !== 0) process.exit(code);
}

// ── skills (host-local) ──────────────────────────────────────────────────────

/**
 * `lastlight skills <install|list|uninstall>` — install the Last Light Claude
 * Code skills into a local Claude Code instance. Operates on local files (and
 * shells out to the `claude` CLI when present), not over HTTP. See
 * src/skills-install.ts.
 */
async function cmdSkills(): Promise<void> {
  const scope = flags.scope === "project" ? "project" : "user";
  const { skills } = await import("./skills-install.js");
  await skills(positionals.slice(1), {
    scope,
    noMarketplace: flags["no-marketplace"] === true,
    local: flags.local === true,
  });
}

// ── oauth (host-local) ─────────────────────────────────────────────────────

/**
 * `lastlight oauth <login|list|status|logout|test>` — manage subscription
 * logins (Codex / Claude Pro / Copilot). Host-local: runs the browser OAuth
 * flow and writes auth.json under $STATE_DIR where the harness reads it. See
 * src/cli/oauth-cli.ts.
 */
async function cmdOAuth(): Promise<void> {
  const { oauth } = await import("./oauth-cli.js");
  await oauth(positionals.slice(1), {
    authFile: typeof flags["auth-file"] === "string" ? flags["auth-file"] : undefined,
    stateDir: typeof flags["state-dir"] === "string" ? flags["state-dir"] : undefined,
    json: flags.json === true,
  });
}

// ── auth revoke-all (admin API) ──────────────────────────────────────────────

/** `lastlight auth revoke-all` — sign every admin session out, this one included. */
async function cmdRevokeAll(): Promise<void> {
  const t = target();
  const data = (await apiPost("/admin/api/auth/revoke-all", {})) as { message?: string };
  if (flags.json) return out("", data);
  console.log(chalk.green(`✓ ${data.message ?? "Every session is signed out."}`));
  console.log(chalk.dim(`  Your own session ended too — sign in again: lastlight login ${t.url}`));
}

// ── jira (host-local; shells into the container) ─────────────────────────────

async function cmdJira(): Promise<void> {
  // Exactly `lastlight jira help` or `lastlight jira webhook help` — a trailing
  // `help` after a real subcommand is an unknown argument, not a help request.
  const rest = positionals.slice(1);
  if ((rest.length === 1 && rest[0] === "help") || (rest.length === 2 && rest[0] === "webhook" && rest[1] === "help")) {
    console.log(HELP_TOPICS.jira);
    return;
  }
  const { jiraCommand } = await import("./jira-cli.js");
  await jiraCommand(positionals.slice(1), {
    home: typeof flags.home === "string" ? flags.home : undefined,
    yes: flags.yes === true,
  });
}

// ── facts (host-local) ───────────────────────────────────────────────────────

/**
 * `lastlight facts <extractor>` — deterministic program analysis of a diff.
 *
 * `code-facts` ships INSIDE this CLI rather than only in the sandbox image
 * (`docs/plans/deterministic-pr-levers.md` §Decisions, D1). The reason is
 * measurement, not convenience:
 * the eval harness defaults to `--sandbox none` — in-process, on the host —
 * rejects `docker`/`smol`, and needs `/dev/kvm` for `gondolin`, so no eval
 * configuration on a Mac can see `/opt/lastlight/`. An image-only toolchain
 * would be a pipeline nobody could measure.
 *
 * The import is DYNAMIC and must stay that way: `ts-morph` is ~14 MB of
 * vendored compiler, and putting it on the startup path would make
 * `lastlight login` pay for it.
 *
 * It is also installed as the `lastlight-facts` bin (from the
 * `lastlight-code-facts` package), which is the name a workflow phase resolves
 * via `LASTLIGHT_FACTS_BIN` → `PATH` → `/opt/lastlight/bin`.
 */
async function cmdFacts(): Promise<void> {
  const { runCli } = await import("lastlight-code-facts");
  // The one place `console.*` is correct — this is the terminal surface.
  const code = runCli(process.argv.slice(3), {
    out: (s) => console.log(s),
    err: (s) => console.error(chalk.red(s)),
  });
  process.exit(code);
}

// ── dispatch ─────────────────────────────────────────────────────────────────

async function main() {
  const cmd = positionals[0];

  // `--version` / `-v` / `lastlight version` → print just the version and exit.
  if (flags.version || cmd === "version") {
    out(cliVersion(), { version: cliVersion() });
    process.exit(0);
  }

  // `lastlight help [topic]` → the topic detail, or the compact index.
  if (cmd === "help") {
    const topic = positionals[1];
    console.log(topic && HELP_TOPICS[topic] ? HELP_TOPICS[topic] : HELP);
    process.exit(0);
  }

  // `lastlight <cmd> help` / `lastlight <cmd> --help` → that command's detail.
  if (cmd && HELP_TOPICS[cmd] && (positionals[1] === "help" || flags.help)) {
    console.log(HELP_TOPICS[cmd]);
    process.exit(0);
  }

  if (!cmd || flags.help) {
    console.log(HELP);
    process.exit(0);
  }

  switch (cmd) {
    case "setup": return cmdSetup();
    case "login": return cmdLogin();
    case "logout": return cmdLogout();
    case "use": return cmdUse();
    case "status":
    case "whoami": return cmdStatus();
    case "workflow":
    case "workflows": return cmdWorkflow();
    case "session":
    case "sessions": return cmdSession();
    case "logs":
    case "log": {
      // `logs search <q>` or legacy `log search <q>`
      if (positionals[1] === "search") return cmdLogsSearch(positionals[2]);
      die('Usage: lastlight logs search "<text>"');
      return;
    }
    case "approvals": return cmdApprovals();
    case "cron":
    case "crons": return cmdCron();
    case "fork": return cmdFork();
    case "pr": return cmdPr();
    case "mcp": return cmdMcp();
    case "repo": return cmdRepo();
    case "skills": return cmdSkills();
    case "facts": return cmdFacts();
    case "oauth": return cmdOAuth();
    case "auth":
      // `auth revoke-all` is the instance's session switch; the rest of `auth`
      // stays the alias of `oauth` it always was.
      if (positionals[1] === "revoke-all") return cmdRevokeAll();
      return cmdOAuth();
    case "server": return cmdServer();
    case "jira": return cmdJira();
    case "stats": return cmdStats();
    case "activity": return cmdActivity();
    case "chat": return cmdChat();
    case "build": return cmdBuild();
    case "triage":
    case "review":
    case "health":
    case "security":
    case "verify":
    case "qa-test":
    case "demo": return cmdSkill(cmd);
    default: return cmdDefaultRef(cmd);
  }
}

main().catch((err) => {
  console.error(chalk.red("Fatal:"), err?.message || err);
  process.exit(1);
});
