/**
 * End-to-end harness: drives the REAL server path with no paid model.
 *
 *   webhook payload → GitHubWebhookConnector (HMAC-verified) → router →
 *   dispatcher → dispatchWorkflow → runSimpleWorkflow → runner →
 *   agentic-pi (`scripted/<key>` models) → `--sandbox none` against a temp git
 *   repo → FakeGitHub
 *
 * The server is booted with the production `startServer()` (src/server.ts) —
 * not a re-assembly of its parts — so the harness exercises the exact wiring a
 * deployment runs. The only redirections, each of an EXTERNAL dependency:
 *
 *  - **GitHub REST** → `FakeGitHub` (`lastlight-shared/test-support`), through
 *    `startServer`'s `testing.githubApiBaseUrl` seam. The GitHub App path is
 *    real: a throwaway RSA key signs the App JWT, installation discovery and the
 *    token exchange hit the fake.
 *  - **git remotes** → a local bare repo. A private `GIT_CONFIG_GLOBAL` (and,
 *    for the harness's own host git, `LASTLIGHT_HOST_GIT_CONFIG_GLOBAL`) rewrites
 *    `https://github.com/` to `file://<root>/remotes/`, so the sandbox's
 *    pre-clone and fetches work unchanged and offline. The same repo backs
 *    FakeGitHub's git data, so `github_publish` commits land in it.
 *  - **Agent models** → agentic-pi's test-only scripted provider: every
 *    `models.*` key maps to `scripted/<key>` and the test registers the turns
 *    with `registerScript` from `agentic-pi/testing`.
 *  - **Jira REST** (only when `jira` is given) → `FakeJira` (./fake-jira.ts),
 *    through `JIRA_SITE_URL` — the seam a real site uses.
 *  - **Slack Web API** (opt-in, `slack: true`) → `FakeSlack` (`./fake-slack.ts`),
 *    through `startServer`'s `testing.slackApiUrl` seam. The connector runs in
 *    webhook mode: inbound events and button clicks are signed with the test
 *    signing secret and POSTed to the real `/webhooks/slack` routes.
 *  - **The cheap LLM helpers** (classifier / screener, `engine/llm.ts`) → a
 *    loopback OpenAI-compatible endpoint, declared as an ordinary `providers:`
 *    entry — the deployment seam for a self-hosted gateway, nothing test-only.
 *
 * Process-wide state (env, the runtime config, the asset roots) is set per
 * harness and restored by `stop()`. Run one harness per test file — the e2e
 * vitest project runs files serially.
 */
import { execFileSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as toYaml } from "yaml";
import {
  startFakeGitHub,
  type FakeGitHub,
  type FakeGitHubOptions,
  type PullFile,
} from "lastlight-shared/test-support";
import { startServer, type ServerHandle } from "#src/server.js";
import type { StateDb, WorkflowRun } from "#src/state/db.js";
import { resetRuntimeConfigForTests } from "#src/config/config.js";
import { resetRepoConfigForTests } from "#src/config/repo-config.js";
import { SessionManager } from "#src/connectors/messaging/session-manager.js";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { startFakeJira, type FakeJira, type FakeJiraTicket, type JiraTicketTranscript } from "./fake-jira.js";
import { startFakeSlack, type FakeSlack, type FakeSlackOptions, type SlackThreadTranscript } from "./fake-slack.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const HISTORIES_DIR = join(HERE, "histories");

export const WEBHOOK_SECRET = "e2e-webhook-secret";
export const ADMIN_PASSWORD = "e2e-admin-password";
export const BOT_NAME = "last-light";
export const JIRA_WEBHOOK_SECRET = "e2e-jira-webhook-secret";
export const JIRA_BOT_ACCOUNT_ID = "acct-bot";
export const SLACK_SIGNING_SECRET = "e2e-slack-signing-secret";

/** One chat-completions request the helper-LLM fake served. */
export interface HelperLlmCall {
  model: string;
  system: string;
  user: string;
  reply: string;
}

/** Answer one helper-LLM request. Default: {@link defaultHelperReply}. */
export type HelperLlmResponder = (req: { model: string; system: string; user: string }) => string;

/**
 * The classifier says WORK-shaped triage, the screener says clean. Identified by
 * the system prompt each helper sends (`INJECTION:` is the screener's grammar).
 */
export function defaultHelperReply(req: { system: string }): string {
  if (/INJECTION:/.test(req.system)) return "INJECTION: NO\nREASON: NONE";
  return "INTENT: TRIAGE\nREPO: NONE\nISSUE: NONE\nREASON: NONE";
}

export interface HarnessOptions {
  /** Names the history file (`histories/<scenario>.json`). */
  scenario: string;
  owner?: string;
  repo?: string;
  /** The repo's tree on `main`, committed once into the bare remote. */
  files?: Record<string, string>;
  /** Fixtures for the fake (owner/repo/defaultBranch are filled in). */
  github?: Omit<FakeGitHubOptions, "owner" | "repo" | "defaultBranch">;
  /**
   * Model keys → script keys. Every key becomes `scripted/<value>` in
   * `models:`; `default` is always set (to `scripted/default` unless given).
   */
  models?: Record<string, string>;
  /** Extra overlay `config.yaml`, deep-merged by the server's own loader over the harness base. */
  config?: Record<string, unknown>;
  helperLlm?: HelperLlmResponder;
  /** Test durable workflows (#435) to register beside the built-in ports (a same-name one replaces it). */
  durableWorkflows?: readonly WorkflowDefinition[];
  /** Extra overlay files (e.g. `workflows/prompts/x.md`), relative to the overlay root. */
  overlayFiles?: Record<string, string>;
  /**
   * Enable the Jira connector (#501) against a {@link FakeJira} holding these
   * tickets. Every ticket's project maps to the harness repo; `allowedAccountIds`
   * is the connector's allowlist.
   */
  jira?: { tickets: FakeJiraTicket[]; allowedAccountIds: string[] };
  /**
   * Boot the Slack connector (webhook mode) against a FakeSlack. Off by
   * default, so a GitHub-only scenario's server and history are untouched.
   */
  slack?: boolean | FakeSlackOptions;
  /** Extra process env for the server (and so the `--sandbox none` agent); keys must be in `ENV_KEYS`. */
  env?: Record<string, string>;
}

export interface TraceRun {
  workflow: string;
  status: WorkflowRun["status"];
  /** `executions.skill` values, in start order — one per phase that actually ran. */
  executions: { skill: string; success: boolean | null }[];
  /**
   * Phases recorded as skipped (`skip_if` / trigger rule), SORTED: a skip
   * cascade lands several rows in one scheduler tick, so their relative order
   * is timing, not behaviour.
   */
  skipped: string[];
  /** The run's phase ledger (`phaseHistory`) — phase name + outcome, no timestamps. */
  phases: { phase: string; success: boolean }[];
  approvals: { gate: string; status: string }[];
}

export interface History {
  scenario: string;
  runs: TraceRun[];
  /** Mutating GitHub calls, in order (method + path, ids normalised). */
  github: string[];
  /** The Slack threads, normalised (`FakeSlack.transcript`); only on a `slack: true` harness. */
  slack?: SlackThreadTranscript[];
  /** The Jira tickets' comments, with their threads (`FakeJira.transcript`); only on a `jira` harness. */
  jira?: JiraTicketTranscript[];
}

export interface Harness {
  root: string;
  owner: string;
  repo: string;
  /** `owner/repo`. */
  fullName: string;
  github: FakeGitHub;
  /** Present only when the harness was started with `jira`. */
  jira: FakeJira | undefined;
  /** The FakeSlack (`slack: true` only). */
  slack?: FakeSlack;
  /** Sign and POST a Slack Events API `event` (from `slack.userMessage`) to `/webhooks/slack`. */
  deliverSlackEvent: (event: Record<string, unknown>) => Promise<number>;
  /** Sign and POST an interactivity payload (from `slack.clickPayload`) to `/webhooks/slack/interactions`. */
  deliverSlackInteraction: (payload: Record<string, unknown>) => Promise<number>;
  helperLlmCalls: HelperLlmCall[];
  /**
   * Every PR dispatch gate decision, in order (`testing.onPrDispatch`). A
   * dropped dispatch writes nothing, so this is how a test waits for one.
   */
  prDispatches: Array<{ workflowName: string; decision: "run" | "skip" }>;
  /** Every build (stage) gate decision, in order (`testing.onIssueGate`). */
  issueGates: Array<{ decision: "dispatch" | "skip"; reason?: string }>;
  /** Every connector event's dispatch outcome, in order (`testing.onDispatched`). */
  dispatches: Array<{ source: string; type: string; kind: string; reason?: string }>;
  /** The live server's origin, `http://127.0.0.1:<port>`. */
  baseUrl: () => string;
  /** The live server (replaced by {@link Harness.restartServer}). */
  readonly server: ServerHandle;
  readonly db: StateDb;
  /** Bare git remote the fake `https://github.com/<owner>/<repo>.git` resolves to. */
  remoteDir: string;
  /** Run git with the harness's private global config (the URL rewrite). */
  git: (args: string[], cwd?: string) => string;
  /**
   * Commit `files` onto `branch` (created from `from`, default `main`, when it
   * does not exist yet) and push it to the remote — a contributor's push.
   * Returns the new head SHA.
   */
  pushCommit: (branch: string, files: Record<string, string>, message: string, from?: string) => string;
  /** The changed files between two refs on the remote, in `GET /pulls/:n/files` shape. */
  diffFiles: (base: string, head: string) => PullFile[];
  /** Point `refs/pull/<n>/head` at `sha` on the remote, as GitHub does for every PR. */
  setPullRef: (prNumber: number, sha: string) => void;
  /** `main`'s SHA on the remote. */
  mainSha: () => string;
  deliverWebhook: (event: string, payload: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
  /** POST a Jira admin-webhook delivery, signed as Jira signs it (or with `secret` instead). */
  /**
   * POST a delivery to `/webhooks/jira`, signed as the admin webhook signs it, or,
   * with `via: "automation"`, the body as given (a string: a flow's rendered body)
   * with the secret in `X-Lastlight-Secret`, as a Jira Automation flow sends it.
   */
  deliverJiraWebhook: (
    payload: Record<string, unknown> | string,
    opts?: { secret?: string; via?: "webhook" | "automation" },
  ) => Promise<{ status: number }>;
  /** Close the server and boot a fresh one on the same state dir + DB — exercises boot recovery. */
  restartServer: (opts?: { config?: Record<string, unknown> }) => Promise<void>;
  admin: AdminClient;
  /** Poll the DB until `pick` returns a run, or throw after `timeoutMs`. */
  waitForRun: (
    pick: (runs: WorkflowRun[]) => WorkflowRun | undefined,
    opts?: { timeoutMs?: number; label?: string },
  ) => Promise<WorkflowRun>;
  /** Every run the DB holds, oldest first. */
  runs: () => Promise<WorkflowRun[]>;
  trace: () => Promise<History>;
  /** Write `histories/<scenario>.json` and return what was written. */
  recordHistory: () => Promise<History>;
  stop: () => Promise<void>;
}

export interface AdminClient {
  /** An authenticated `GET /admin/api<path>`. */
  get: (path: string) => Promise<unknown>;
  /** An authenticated `<method> /admin/api<path>` with a JSON body. Throws on a non-2xx. */
  send: (method: "POST" | "DELETE", path: string, body?: unknown) => Promise<unknown>;
  /** `POST /api/run` (the CLI's `lastlight run`), authenticated like the dashboard. */
  run: (workflow: string, context: Record<string, unknown>) => Promise<unknown>;
  approvals: () => Promise<Array<{ id: string; gate: string; status: string; workflowRunId: string }>>;
  respond: (
    approvalId: string,
    decision: "approved" | "rejected",
    reason?: string,
  ) => Promise<{ status: string; resume?: string }>;
}

/**
 * A fan-out's lane rows (`<phase>_branch_<id>`, no `_retry`/`_check`/`_regate`
 * suffix) start together, so which one's row lands first is scheduling, not
 * behaviour. Each consecutive run of them is written in skill order, so a
 * history file does not change from one run to the next.
 */
const LANE_ROW = /_branch_[^_]+$/;
function lanesInOrder<T extends { skill: string }>(rows: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < rows.length; ) {
    if (!LANE_ROW.test(rows[i]!.skill)) {
      out.push(rows[i++]!);
      continue;
    }
    let j = i;
    while (j < rows.length && LANE_ROW.test(rows[j]!.skill)) j++;
    out.push(...rows.slice(i, j).sort((a, b) => a.skill.localeCompare(b.skill)));
    i = j;
  }
  return out;
}

const ENV_KEYS = [
  "STATE_DIR",
  "DB_PATH",
  "DATABASE_URL",
  "LASTLIGHT_OVERLAY_DIR",
  "LASTLIGHT_SKIP_DOTENV",
  "LASTLIGHT_SANDBOX",
  "LASTLIGHT_MODEL",
  "LASTLIGHT_MODELS",
  "LASTLIGHT_PROVIDERS",
  "LASTLIGHT_SESSIONS_DIR",
  "LASTLIGHT_LOCAL_DEV",
  "LASTLIGHT_WRITE_GLOBAL_GIT",
  "LASTLIGHT_OTEL_ENABLED",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "WEBHOOK_SECRET",
  "ADMIN_PASSWORD",
  "ADMIN_SECRET",
  "LASTLIGHT_AUTH_DISABLED",
  "BOT_LOGIN",
  "PORT",
  "PUBLIC_URL",
  "SLACK_BOT_TOKEN",
  "SLACK_SIGNING_SECRET",
  "SLACK_MODE",
  "SLACK_APP_TOKEN",
  "SLACK_ALLOWED_USERS",
  "SLACK_DELIVERY_CHANNEL",
  "SLACK_HOME_CHANNEL",
  "CHAT_BATCH_DEBOUNCE_MS",
  "EXPLORE_DEFAULT_REPO",
  "OPENCODE_MODELS",
  "OPENCODE_MODEL",
  "APPROVAL_GATES",
  "E2E_HELPER_LLM_KEY",
  "GIT_CONFIG_GLOBAL",
  "LASTLIGHT_HOST_GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AGENTIC_PI_SCRIPT_FILE",
  "LASTLIGHT_FACTS_BIN",
  "JIRA_SITE_URL",
  "JIRA_CLOUD_ID",
  "JIRA_EMAIL",
  "JIRA_API_TOKEN",
  "E2E_MCP_DOCS_TOKEN",
  "JIRA_WEBHOOK_SECRET",
] as const;

/**
 * The workspace's own code-facts CLI, which the pr-review analysis phases run
 * as a process (`${LASTLIGHT_FACTS_BIN:-…}`). Core has no package edge to it, by
 * design, so it is found by path, as the evals harness finds it. The e2e CI job
 * builds it.
 */
const FACTS_BIN = join(HERE, "..", "..", "..", "..", "packages", "code-facts", "dist", "cli.js");

/** A cron's declared `name:` (what `disabled.crons` matches), else its file name. */
function cronName(file: string, text: string): string {
  return /^name:\s*["']?([^"'\s#]+)/m.exec(text)?.[1] ?? file.replace(/\.ya?ml$/, "");
}

/**
 * Every built-in cron (`apps/server/crons/*.yaml`, by its declared name), read
 * off disk so a new one is covered without touching this list. They tick
 * on the wall clock: `check-prs-awaiting-review` fires at :00 and :30 and
 * dispatched a real `pr-review` into whatever scenario happened to straddle
 * the half hour (the pr-fix e2e failed on CI exactly so).
 */
const CRONS_DIR = join(HERE, "..", "..", "crons");
const BUILTIN_CRONS = readdirSync(CRONS_DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => cronName(f, readFileSync(join(CRONS_DIR, f), "utf8")));

/**
 * `cfg` with every cron — built-in, and any `crons/*.yaml` the test's overlay
 * adds — in `disabled.crons`, UNIONED with whatever the test set there: the
 * config merge replaces arrays, so a test's own `disabled.crons` must not
 * re-enable the wall-clock ticks.
 */
function withCronsDisabled(cfg: Record<string, unknown>, overlayFiles: Record<string, unknown> | undefined): Record<string, unknown> {
  const overlayCrons = Object.entries(overlayFiles ?? {})
    .filter(([p]) => /^crons\/[^/]+\.ya?ml$/.test(p))
    .map(([p, text]) => cronName(p.slice("crons/".length), typeof text === "string" ? text : ""));
  const disabled = isPlainObject(cfg.disabled) ? (cfg.disabled as Record<string, unknown>) : {};
  const own = Array.isArray(disabled.crons) ? (disabled.crons as unknown[]).filter((c): c is string => typeof c === "string") : [];
  return { ...cfg, disabled: { ...disabled, crons: [...new Set([...own, ...BUILTIN_CRONS, ...overlayCrons])] } };
}

/** Every model key a packaged workflow or helper resolves, so nothing falls through to a real provider. */
const DEFAULT_MODEL_KEYS = [
  "triage",
  "answer",
  "guardrails",
  "architect",
  "executor",
  "reviewer",
  "fix",
  "pr",
  "review",
  "review-triage",
  "review-survey",
  "pr-fix",
  "pr-comment",
  "comment",
  "explore",
  "chat",
];

export async function startHarness(opts: HarnessOptions): Promise<Harness> {
  const owner = opts.owner ?? "acme";
  const repo = opts.repo ?? "widgets";
  const fullName = `${owner}/${repo}`;
  const root = mkdtempSync(join(tmpdir(), `lastlight-e2e-${opts.scenario}-`));
  // The repo-config layer cache is process-wide (its TTL entries name an
  // unpacked tree under a state dir): every harness is a fresh deployment, so
  // a previous scenario's layer, and its now-deleted tree, must not carry over.
  resetRepoConfigForTests();
  const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));

  // ── git: a bare remote + the URL rewrite every git process will read ────
  const remotesRoot = join(root, "remotes");
  const remoteDir = join(remotesRoot, owner, `${repo}.git`);
  const gitconfig = join(root, "gitconfig");
  writeFileSync(
    gitconfig,
    [
      `[url "file://${remotesRoot}/"]`,
      `\tinsteadOf = https://github.com/`,
      `[user]`,
      `\tname = e2e`,
      `\temail = e2e@example.invalid`,
      `[init]`,
      `\tdefaultBranch = main`,
      `[protocol "file"]`,
      `\tallow = always`,
      "",
    ].join("\n"),
  );
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  // The harness's own host git (pre-clone, checkpoints, post-review) never
  // reads GIT_CONFIG_GLOBAL — only this operator-set file (src/sandbox/host-git.ts).
  process.env.LASTLIGHT_HOST_GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  const git = (args: string[], cwd?: string): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  mkdirSync(remoteDir, { recursive: true });
  git(["init", "--bare", "--initial-branch=main", remoteDir]);
  const seedDir = join(root, "seed");
  mkdirSync(seedDir);
  git(["init", "--initial-branch=main", seedDir]);
  const files = opts.files ?? { "README.md": `# ${repo}\n` };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(seedDir, path)), { recursive: true });
    writeFileSync(join(seedDir, path), content);
  }
  git(["add", "-A"], seedDir);
  git(["commit", "-m", "initial"], seedDir);
  git(["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`], seedDir);
  git(["push", "origin", "main"], seedDir);

  // ── fakes ───────────────────────────────────────────────────────────────
  const github = await startFakeGitHub({
    ...(opts.github ?? {}),
    owner,
    repo,
    defaultBranch: "main",
    // `github_publish` builds its commits here, as GitHub does, attributed to the App.
    gitRemote: { dir: remoteDir, author: { name: `${BOT_NAME}[bot]`, email: `${BOT_NAME}[bot]@users.noreply.github.com` } },
  });
  const jira = opts.jira
    ? await startFakeJira({ botAccountId: JIRA_BOT_ACCOUNT_ID, tickets: opts.jira.tickets })
    : undefined;
  const slack = opts.slack ? await startFakeSlack(opts.slack === true ? {} : opts.slack) : undefined;
  const helperLlmCalls: HelperLlmCall[] = [];
  const prDispatches: Harness["prDispatches"] = [];
  const issueGates: Harness["issueGates"] = [];
  const dispatches: Harness["dispatches"] = [];
  const helper = await startHelperLlm(opts.helperLlm ?? defaultHelperReply, helperLlmCalls);

  // ── config: a throwaway App key, an overlay, the env the loader reads ────
  const pemPath = join(root, "app.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(pemPath, privateKey.export({ type: "pkcs1", format: "pem" }));

  const models: Record<string, string> = {};
  for (const key of DEFAULT_MODEL_KEYS) models[key] = `scripted/${key}`;
  for (const [key, script] of Object.entries(opts.models ?? {})) models[key] = `scripted/${script}`;
  models.default ??= "scripted/default";
  // The helpers go to the loopback fake, never to a scripted agent.
  models.classifier = "e2ehelper/classifier";
  models.screener = "e2ehelper/screener";

  const overlayDir = join(root, "overlay");
  mkdirSync(overlayDir);
  const baseConfig: Record<string, unknown> = {
    managedRepos: [fullName],
    models,
    sandbox: { backend: "none" },
    providers: {
      e2ehelper: {
        baseUrl: `${helper.url}/v1`,
        api: "openai-completions",
        envKey: "E2E_HELPER_LLM_KEY",
        host: "127.0.0.1",
        fastModel: "classifier",
      },
    },
    // Nothing in a test should tick on its own: no sandbox sweep, and no cron
    // (built-in or overlay-added) — `withCronsDisabled` adds them to
    // `disabled.crons` on every config the harness writes, dropped at load so
    // none is ever scheduled.
    cleanup: { sandbox: { enabled: false } },
    ...(opts.jira
      ? {
          jira: {
            enabled: true,
            allowedAccountIds: opts.jira.allowedAccountIds,
            projects: Object.fromEntries(
              opts.jira.tickets.map((t) => [t.key.split("-")[0], { repo: fullName }]),
            ),
          },
        }
      : {}),
  };
  writeFileSync(join(overlayDir, "config.yaml"), toYaml(withCronsDisabled(deepMerge(baseConfig, opts.config ?? {}), opts.overlayFiles)));
  for (const [path, content] of Object.entries(opts.overlayFiles ?? {})) {
    mkdirSync(dirname(join(overlayDir, path)), { recursive: true });
    writeFileSync(join(overlayDir, path), content);
  }

  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const env: Record<string, string> = {
    STATE_DIR: stateDir,
    LASTLIGHT_OVERLAY_DIR: overlayDir,
    LASTLIGHT_SKIP_DOTENV: "1",
    LASTLIGHT_LOCAL_DEV: "1",
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY_PATH: pemPath,
    // The agent's credential: with the fake base URL set the executor never
    // mints (agent-executor `resolveGithubApp`), it forwards this static token.
    GITHUB_TOKEN: "e2e-agent-token",
    WEBHOOK_SECRET,
    ADMIN_PASSWORD,
    ADMIN_SECRET: "e2e-admin-secret",
    E2E_HELPER_LLM_KEY: "e2e",
    PUBLIC_URL: "http://127.0.0.1",
    LASTLIGHT_FACTS_BIN: FACTS_BIN,
    ...(jira
      ? {
          JIRA_SITE_URL: jira.url,
          JIRA_EMAIL: "bot@example.invalid",
          JIRA_API_TOKEN: "e2e-jira-token",
          JIRA_WEBHOOK_SECRET,
        }
      : {}),
    // Slack in webhook mode against the FakeSlack. The batcher's settle window
    // off: a message routes the moment it arrives, so nothing waits on a timer.
    ...(slack
      ? { SLACK_BOT_TOKEN: "xoxb-e2e", SLACK_SIGNING_SECRET, SLACK_MODE: "webhook", CHAT_BATCH_DEBOUNCE_MS: "0" }
      : {}),
    ...(opts.env ?? {}),
  };
  // The git keys were set above, for the remote rewrite; everything else starts clean.
  for (const k of ENV_KEYS) {
    if (!(k in env) && !k.startsWith("GIT_") && k !== "LASTLIGHT_HOST_GIT_CONFIG_GLOBAL") delete process.env[k];
  }
  Object.assign(process.env, env);

  const boot = async (): Promise<ServerHandle> => {
    resetRuntimeConfigForTests();
    return startServer({
      port: 0,
      hostname: "127.0.0.1",
      testing: {
        githubApiBaseUrl: github.url,
        skipOrphanedSandboxCleanup: true,
        onPrDispatch: (e) => prDispatches.push(e),
        onIssueGate: (e) => issueGates.push(e),
        onDispatched: (e) => dispatches.push(e),
        ...(slack ? { slackApiUrl: slack.apiUrl } : {}),
      },
      ...(opts.durableWorkflows ? { durableWorkflows: opts.durableWorkflows } : {}),
    });
  };
  let server = await boot();

  const base = () => `http://127.0.0.1:${server.port}`;

  const pushCommit: Harness["pushCommit"] = (branch, changes, message, from = "main") => {
    git(["fetch", "-q", "origin"], seedDir);
    const exists = git(["ls-remote", "--heads", "origin", branch], seedDir) !== "";
    git(["checkout", "-q", "-B", branch, exists ? `origin/${branch}` : `origin/${from}`], seedDir);
    for (const [path, content] of Object.entries(changes)) {
      mkdirSync(dirname(join(seedDir, path)), { recursive: true });
      writeFileSync(join(seedDir, path), content);
    }
    git(["add", "-A"], seedDir);
    git(["commit", "-q", "-m", message], seedDir);
    git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], seedDir);
    return git(["rev-parse", "HEAD"], seedDir);
  };
  const diffFiles = (base: string, head: string): PullFile[] => {
    const range = `${base}...${head}`;
    const out = git(["diff", "--name-status", range], remoteDir);
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [st, filename] = line.split("\t") as [string, string];
        const [adds, dels] = git(["diff", "--numstat", range, "--", filename], remoteDir).split("\t");
        const patch = git(["diff", range, "--", filename], remoteDir);
        const additions = Number(adds) || 0;
        const deletions = Number(dels) || 0;
        return {
          sha: head,
          filename,
          status: st === "A" ? "added" : st === "D" ? "removed" : "modified",
          additions,
          deletions,
          changes: additions + deletions,
          patch: patch.slice(patch.indexOf("@@")),
        } satisfies PullFile;
      });
  };
  github.setCompareResolver((base, head) => {
    try {
      return diffFiles(base, head);
    } catch {
      return []; // an unknown ref: answer "identical" rather than crash the fake
    }
  });
  const setPullRef = (prNumber: number, sha: string) => {
    git(["update-ref", `refs/pull/${prNumber}/head`, sha], remoteDir);
  };
  const mainSha = () => git(["rev-parse", "main"], remoteDir);

  const deliverWebhook: Harness["deliverWebhook"] = async (event, payload) => {
    const body = JSON.stringify(payload);
    const sig = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`;
    const res = await fetch(`${base()}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": sig,
      },
      body,
    });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };

  const deliverJiraWebhook: Harness["deliverJiraWebhook"] = async (payload, o) => {
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    const secret = o?.secret ?? JIRA_WEBHOOK_SECRET;
    const auth: Record<string, string> =
      o?.via === "automation"
        ? { "x-lastlight-secret": secret }
        : { "x-atlassian-webhook-identifier": randomUUID(), "x-hub-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` };
    const res = await fetch(`${base()}/webhooks/jira`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body,
    });
    return { status: res.status };
  };
  const slackPost = async (path: string, body: string, contentType: string): Promise<number> => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac("sha256", SLACK_SIGNING_SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
    const res = await fetch(`${base()}${path}`, {
      method: "POST",
      headers: { "content-type": contentType, "x-slack-request-timestamp": ts, "x-slack-signature": sig },
      body,
    });
    await res.text();
    return res.status;
  };
  const deliverSlackEvent: Harness["deliverSlackEvent"] = (event) =>
    slackPost(
      "/webhooks/slack",
      JSON.stringify({ type: "event_callback", team_id: event.team, event_id: `Ev${randomUUID().slice(0, 8)}`, event }),
      "application/json",
    );
  const deliverSlackInteraction: Harness["deliverSlackInteraction"] = (payload) =>
    slackPost(
      "/webhooks/slack/interactions",
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
      "application/x-www-form-urlencoded",
    );

  let adminToken: string | undefined;
  const adminFetch = async (path: string, init?: RequestInit): Promise<unknown> => {
    if (!adminToken) {
      const res = await fetch(`${base()}/admin/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: ADMIN_PASSWORD }),
      });
      if (!res.ok) throw new Error(`admin login failed: ${res.status} ${await res.text()}`);
      adminToken = ((await res.json()) as { token: string }).token;
    }
    const res = await fetch(`${base()}/admin/api${path}`, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}`, ...(init?.headers ?? {}) },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`admin ${init?.method ?? "GET"} ${path} → ${res.status}: ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const admin: AdminClient = {
    get: (path) => adminFetch(path),
    send: (method, path, body) =>
      adminFetch(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    run: async (workflow, context) => {
      await adminFetch("/approvals"); // logs in
      const res = await fetch(`${base()}/api/run`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ workflow, context }),
      });
      if (!res.ok) throw new Error(`POST /api/run → ${res.status}: ${await res.text()}`);
      return res.json();
    },
    approvals: async () => {
      const out = (await adminFetch("/approvals")) as unknown;
      const list = Array.isArray(out) ? out : ((out as { approvals?: unknown[] })?.approvals ?? []);
      return list as Array<{ id: string; gate: string; status: string; workflowRunId: string }>;
    },
    respond: async (id, decision, reason) =>
      (await adminFetch(`/approvals/${encodeURIComponent(id)}/respond`, {
        method: "POST",
        body: JSON.stringify({ decision, ...(reason ? { reason } : {}) }),
      })) as { status: string; resume?: string },
  };

  const runs = async (): Promise<WorkflowRun[]> =>
    (await server.db.runs.listRecent(500)).slice().sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  const waitForRun: Harness["waitForRun"] = async (pick, o) => {
    const deadline = Date.now() + (o?.timeoutMs ?? 120_000);
    for (;;) {
      const hit = pick(await runs());
      if (hit) {
        // A run's row turns terminal BEFORE its finish work (the checklist's
        // final edit, the completion ping) runs: wait for that too, so a test
        // reading what a finished run posted never races it.
        if (["succeeded", "failed", "cancelled"].includes(hit.status)) await server.settled();
        return hit;
      }
      if (Date.now() > deadline) {
        const seen = (await runs()).map((r) => `${r.workflowName}:${r.status}@${r.currentPhase}`).join(", ");
        throw new Error(`timed out waiting for ${o?.label ?? "run"} (runs: ${seen || "none"})`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  // A Slack thread's recorded conversation, through the server's own store.
  const threadConversation = async (channel: string, threadTs: string) => {
    const sessions = new SessionManager(server.db.client, server.db.dialect);
    const session = await sessions.findActiveThreadSession("slack", channel, threadTs, { includeStale: true });
    return session ? (await sessions.getHistory(session.id)).map((m) => ({ role: m.role, content: m.content })) : undefined;
  };

  const trace = async (): Promise<History> => {
    const out: TraceRun[] = [];
    for (const run of await runs()) {
      const execs = await server.db.executions.getExecutionsForWorkflowRun(run.id, run.triggerId, run.workflowName);
      const approvals = await server.db.approvals.listForWorkflow(run.id);
      out.push({
        workflow: run.workflowName,
        status: run.status,
        executions: lanesInOrder(
          execs.filter((e) => e.stopReason !== "skipped").map((e) => ({ skill: e.skill, success: e.success ?? null })),
        ),
        skipped: execs
          .filter((e) => e.stopReason === "skipped")
          .map((e) => e.skill)
          .sort(),
        phases: run.phaseHistory.map((p) => ({ phase: p.phase, success: p.success })),
        approvals: approvals.map((a) => ({ gate: a.gate, status: a.status })),
      });
    }
    return {
      scenario: opts.scenario,
      runs: out,
      // App token exchanges are auth plumbing (their count tracks Octokit
      // caching, not behaviour), and in-place comment edits are the status
      // checklist re-rendering (their count and interleaving are timing) — the
      // baseline is every other repo-facing write, in order.
      github: github.calls
        .filter((c) => !c.path.startsWith("/app/"))
        .filter((c) => !(c.method === "PATCH" && /\/issues\/comments\/\d+$/.test(c.path)))
        .map((c) => `${c.method} ${c.path.replace(/\/\d{3,}(?=\/|$)/g, "/:id")}`),
      ...(slack ? { slack: await slack.transcript(threadConversation) } : {}),
      ...(jira ? { jira: jira.transcript() } : {}),
    };
  };

  const recordHistory = async (): Promise<History> => {
    // A Web API method FakeSlack does not serve is a gap in the fake, never a pass.
    if (slack?.unknownCalls.length) {
      throw new Error(`FakeSlack: unserved Web API methods: ${slack.unknownCalls.map((c) => c.method).join(", ")}`);
    }
    const history = await trace();
    mkdirSync(HISTORIES_DIR, { recursive: true });
    writeFileSync(join(HISTORIES_DIR, `${opts.scenario}.json`), JSON.stringify(history, null, 2) + "\n");
    return history;
  };

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await server.close().catch(() => {});
    await github.close();
    await jira?.close();
    await slack?.close();
    await new Promise<void>((r) => helper.server.close(() => r()));
    resetRuntimeConfigForTests();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (!process.env.E2E_KEEP_ROOT) rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    owner,
    repo,
    fullName,
    github,
    jira,
    ...(slack ? { slack } : {}),
    deliverSlackEvent,
    deliverSlackInteraction,
    helperLlmCalls,
    baseUrl: base,
    prDispatches,
    issueGates,
    dispatches,
    get server() {
      return server;
    },
    get db() {
      return server.db;
    },
    remoteDir,
    git,
    pushCommit,
    setPullRef,
    diffFiles,
    mainSha,
    deliverWebhook,
    deliverJiraWebhook,
    restartServer: async (o) => {
      await server.close();
      // A config edit made while the server was down (deep-merged over the
      // scenario's own overlay), read by the next boot.
      if (o?.config) {
        writeFileSync(
          join(overlayDir, "config.yaml"),
          toYaml(withCronsDisabled(deepMerge(deepMerge(baseConfig, opts.config ?? {}), o.config), opts.overlayFiles)),
        );
      }
      adminToken = undefined;
      server = await boot();
    },
    admin,
    waitForRun,
    runs,
    trace,
    recordHistory,
    stop,
  };
}

async function startHelperLlm(
  respond: HelperLlmResponder,
  calls: HelperLlmCall[],
): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          stream?: boolean;
          messages: { role: string; content: string | Array<{ type: string; text?: string }> }[];
        };
        // pi-ai sends content as a string or as text parts.
        const text = (c: string | Array<{ type: string; text?: string }>) =>
          typeof c === "string" ? c : c.map((p) => p.text ?? "").join("");
        const of = (role: string) => body.messages.filter((m) => m.role === role).map((m) => text(m.content)).join("\n");
        const system = [of("system"), of("developer")].filter(Boolean).join("\n");
        const user = of("user");
        const reply = respond({ model: body.model, system, user });
        calls.push({ model: body.model, system, user, reply });
        if (body.stream) {
          // pi-ai's `completeSimple` (the review survey) streams, and treats a
          // stream with no finish_reason as a failed call.
          const usage = { prompt_tokens: Math.ceil((system.length + user.length) / 4), completion_tokens: Math.ceil(reply.length / 4) };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: reply } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, server };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v;
  }
  return out;
}
