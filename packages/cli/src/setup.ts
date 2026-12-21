#!/usr/bin/env node
/**
 * Last Light setup wizard — `npx lastlight setup`
 *
 * Guides a user from a bare server to a fully configured Last Light instance.
 * Uses @clack/prompts for the interactive UI and chalk for styling.
 */

import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
  openSync,
  fchmodSync,
  ftruncateSync,
  closeSync,
  constants as fsConstants,
  symlinkSync,
  lstatSync,
  unlinkSync,
} from "node:fs";
import { resolve, join, dirname } from "node:path";
import { Socket } from "node:net";
import { execSync } from "node:child_process";
import * as p from "@clack/prompts";
import chalk from "chalk";
import { OVERLAY_GITIGNORE, detectGh, bootstrapOverlayRepo } from "lastlight-shared";
import { serverUpdate } from "./cli-server.js";
import { PROVIDERS, providerByPrefix, OAUTH_PROVIDERS, oauthProviderById, type ProviderSpec } from "lastlight-shared";
import {
  defaultProviderEnvKey,
  normalizeProviderBaseUrl,
  type ProviderOverrides,
} from "lastlight-shared/providers";
import { isPostgresUrl, parsePgEndpoint, resolvePgDriver } from "lastlight-shared/database-url";

// ── Brand colors ───────────────────────────────────────────────────────────

const gold = chalk.hex("#F0B429");
const teal = chalk.hex("#1A7A8A");
const orange = chalk.hex("#E8752A");
const dim = chalk.dim;
const bright = chalk.white.bold;

// ── Types ───────────────────────────────────────────────────────────────────

export interface SetupConfig {
  /**
   * GitHub integration tier. `undefined` is treated as `app` for backward
   * compatibility. `app` = full GitHub App + webhook; `pat` = a read-only
   * Personal Access Token, CLI-driven, no webhook; `chat` = no GitHub at all.
   */
  mode?: "app" | "pat" | "chat";
  /** GitHub App fields — set only in `app` mode. */
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  WEBHOOK_SECRET?: string;
  /** Personal Access Token — set only in `pat` mode. */
  GITHUB_TOKEN?: string;
  ADMIN_SECRET: string;
  DOMAIN: string;
  /** Model id consumed by agentic-pi / pi-ai, e.g. "anthropic/claude-sonnet-5-5" or "openai/gpt-5.5". */
  LASTLIGHT_MODEL: string;
  /**
   * The chosen provider's API key, set by the wizard. The runtime reads the
   * matching env var (named per `ProviderSpec.envKey`), so we keep the raw
   * value + the env var name and let `buildEnvContent()` serialise the right
   * line. Older versions hard-coded `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` /
   * `OPENROUTER_API_KEY` — those are now passed through verbatim when the
   * user picks one of those providers, so existing .env files keep working.
   */
  providerApiKey: { envKey: string; value: string } | undefined;
  /** Back-compat shims preserving the legacy fields for older callers/tests. */
  ADMIN_PASSWORD?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_APP_TOKEN?: string;
  SLACK_DELIVERY_CHANNEL?: string;
  SLACK_ALLOWED_USERS?: string;
  useCaddy: boolean;
  /** Path to the GitHub App PEM — set only in `app` mode. */
  pemSourcePath?: string;
  /** Repositories the bot manages — written to instance/config.yaml (the overlay). */
  managedRepos: string[];
  /**
   * Provider endpoint overrides — how this deployment points its model calls at
   * its own LLM gateway instead of the vendor (issue #373). Written to the
   * overlay `config.yaml`, NOT to `.env`: a gateway URL is deployment routing,
   * not a credential. The key it authenticates with still goes to
   * `secrets/.env` through `providerApiKey`, like every other provider's.
   */
  providers?: ProviderOverrides;
  /**
   * State-database URL, set ONLY when the operator chose external Postgres.
   *
   * The one config slot the wizard fills through `buildEnvContent()` rather
   * than `buildOverlayConfig()`, and the asymmetry is deliberate rather than an
   * oversight: `database.url` IS a YAML-resolvable slot, so writing it to the
   * overlay is the obvious move — and it is wrong, because setup offers to
   * create a **GitHub repo from `instance/`** at the end, and
   * `buildOverlayConfig()`'s output is the file that gets committed. A
   * `postgres://user:pass@host/db` there is a credential pushed to a git
   * remote, and redaction happens at render time, which cannot un-commit
   * anything. `.env` lives under the overlay's gitignored `secrets/`, where
   * every other credential the wizard collects already goes.
   *
   * Undefined = SQLite, which writes nothing at all.
   */
  DATABASE_URL?: string;
}

// ── Validation helpers (exported for unit tests) ────────────────────────────

export function isPositiveInt(s: string): boolean {
  return /^\d+$/.test(s) && parseInt(s, 10) > 0;
}

/**
 * Try to resolve a PEM path. Checks: as given, relative to cwd, relative
 * to parent dir (for when the wizard chdir'd into a clone), and with ~ expanded.
 * Returns the resolved absolute path or null if not found.
 */
function resolvePem(input: string): string | null {
  let expanded = input;
  if (expanded.startsWith("~/")) {
    expanded = join(process.env.HOME || "", expanded.slice(2));
  }
  const candidates = [
    resolve(expanded),
    resolve("..", expanded),
  ];
  for (const candidate of candidates) {
    if (isPemFile(candidate)) return candidate;
  }
  return null;
}

export function isPemFile(filePath: string): boolean {
  try {
    const content = readFileSync(filePath, "utf8");
    return (
      content.startsWith("-----BEGIN RSA PRIVATE KEY-----") ||
      content.startsWith("-----BEGIN PRIVATE KEY-----")
    );
  } catch {
    return false;
  }
}

export function isSlackBotToken(s: string): boolean {
  return s.startsWith("xoxb-");
}

export function isSlackAppToken(s: string): boolean {
  return s.startsWith("xapp-");
}

// ── .env serialization (exported for unit tests) ────────────────────────────

export function buildEnvContent(config: SetupConfig): string {
  // `undefined` mode is treated as `app` for backward compatibility.
  const mode = config.mode ?? "app";
  const lines: string[] = [
    "# ── Last Light — Environment Variables ─────────────────────",
    "# Generated by: npx lastlight setup",
    "",
    "# ── Overlay (this deployment's private config + assets) ──",
    "LASTLIGHT_OVERLAY_DIR=/app/instance",
    "",
  ];
  if (mode === "app") {
    lines.push(
      "# ── GitHub App (required) ────────────────────────────────",
      `GITHUB_APP_ID=${config.GITHUB_APP_ID}`,
      // PEM lives at instance/secrets/app.pem; the entrypoint copies it to /app/app.pem.
      `GITHUB_APP_PRIVATE_KEY_PATH=./app.pem`,
      // Optional. Installations are discovered from the App JWT and resolved
      // per repository owner, so an App installed on several accounts needs
      // nothing here. Set only as a fallback for a locked-down network.
      config.GITHUB_APP_INSTALLATION_ID
        ? `GITHUB_APP_INSTALLATION_ID=${config.GITHUB_APP_INSTALLATION_ID}`
        : "# GITHUB_APP_INSTALLATION_ID=   # optional — auto-discovered",
      "",
      "# ── Webhook (required) ──────────────────────────────────",
      `WEBHOOK_SECRET=${config.WEBHOOK_SECRET}`,
      "",
    );
  } else if (mode === "pat") {
    lines.push(
      "# ── GitHub (Personal Access Token — read-only, CLI-driven) ──",
      "# No GitHub App / webhook. Trigger workflows from the `lastlight` CLI.",
      `GITHUB_TOKEN=${config.GITHUB_TOKEN}`,
      "",
    );
  } else {
    lines.push(
      "# ── GitHub: none (chat-only mode) ────────────────────────",
      "# Interact via `lastlight chat` and the dashboard.",
      "",
    );
  }
  lines.push(
    "# ── Domain (used by Caddy for TLS) ─────────────────────────────────────",
    `DOMAIN=${config.DOMAIN}`,
    "",
    "# ── Model + provider API key ────────────────────────────────",
    `LASTLIGHT_MODEL=${config.LASTLIGHT_MODEL}`,
    "# Set the env var that matches your LASTLIGHT_MODEL's provider.",
    "# See src/providers.ts for the full registry (anthropic, openai,",
    "# openrouter, google, mistral, groq, cerebras, xai, huggingface,",
    "# moonshotai, nvidia, fireworks, together, deepseek, zai, opencode,",
    "# kimi-coding, minimax).",
    "# On the docker backend the key never enters a sandbox: the model-gateway",
    "# sidecar holds it (on by default; sandbox.modelGateway: false opts out).",
  );
  if (config.providerApiKey) {
    lines.push(`${config.providerApiKey.envKey}=${config.providerApiKey.value}`);
  }
  // State database. SQLite (the default) emits NOTHING — see SetupConfig's
  // DATABASE_URL doc for why the absence is the contract, and why this slot is
  // the one the wizard writes here instead of into the overlay config.yaml.
  if (config.DATABASE_URL) {
    lines.push(
      "",
      "# ── State database (external Postgres) ─────────────────────",
      "# Belongs HERE, not in instance/config.yaml — that file is version-",
      "# controlled and pushed to a GitHub remote.",
      `DATABASE_URL=${config.DATABASE_URL}`,
      "# Driver is auto-detected from the host (*.neon.tech → neon, else pg).",
      "# Uncomment only for Neon behind a custom domain, or to force",
      "# node-postgres against Neon's TCP endpoint:",
      "# DATABASE_DRIVER=neon",
    );
  }

  lines.push(
    "",
    "# ── Admin Dashboard ────────────────────────────────────────",
    `ADMIN_SECRET=${config.ADMIN_SECRET}`,
  );

  if (config.ADMIN_PASSWORD) {
    lines.push(`ADMIN_PASSWORD=${config.ADMIN_PASSWORD}`);
  } else {
    lines.push(
      "# No login method is set, so the dashboard and API refuse every request.",
      "# Set ADMIN_PASSWORD (or Slack/GitHub OAuth) and restart the agent.",
      "# ADMIN_PASSWORD=",
    );
  }

  if (config.SLACK_BOT_TOKEN) {
    lines.push("");
    lines.push("# ── Slack ──────────────────────────────────────────────────");
    lines.push(`SLACK_BOT_TOKEN=${config.SLACK_BOT_TOKEN}`);
    if (config.SLACK_APP_TOKEN) {
      lines.push(`SLACK_APP_TOKEN=${config.SLACK_APP_TOKEN}`);
    }
    if (config.SLACK_DELIVERY_CHANNEL) {
      lines.push(`SLACK_DELIVERY_CHANNEL=${config.SLACK_DELIVERY_CHANNEL}`);
    }
    if (config.SLACK_ALLOWED_USERS) {
      lines.push(`SLACK_ALLOWED_USERS=${config.SLACK_ALLOWED_USERS}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Build the overlay config.yaml (instance/config.yaml) — merged over
 * config/default.yaml.
 *
 * **Nothing secret may be emitted here.** Setup offers to `gh repo create` from
 * `instance/` a few steps later, so whatever this returns is a file with a
 * GitHub remote. `database.url` is a real YAML slot and therefore the tempting
 * exception — it rides `buildEnvContent()` instead (see `SetupConfig.DATABASE_URL`).
 */
export function buildOverlayConfig(config: SetupConfig): string {
  const lines = [
    "# Last Light — private deployment overlay config",
    "# Merged over the public config/default.yaml at startup; arrays replace,",
    "# maps deep-merge, env vars override. Restart the agent to apply:",
    "#   docker compose restart agent",
    "",
    "managedRepos:",
  ];
  if (config.managedRepos.length === 0) {
    lines.push("  []  # add owner/repo entries to restrict the bot to exactly those repos");
    lines.push("# Left empty, the repositories the GitHub App is installed on are the");
    lines.push("# allowlist — so choose \"Only select repositories\" when installing the App.");
  } else {
    for (const repo of config.managedRepos) lines.push(`  - ${repo}`);
  }
  const providers = config.providers ?? {};
  const prefixes = Object.keys(providers);
  if (prefixes.length) {
    lines.push("");
    lines.push("# Provider endpoints — where the model calls actually go. Omit a provider");
    lines.push("# to leave it on its vendor default. The API key stays in secrets/.env.");
    lines.push("providers:");
    for (const prefix of prefixes) {
      const entry = providers[prefix];
      lines.push(`  ${prefix}:`);
      if (entry.baseUrl) lines.push(`    baseUrl: ${entry.baseUrl}`);
      if (entry.api) lines.push(`    api: ${entry.api}`);
      if (entry.envKey) lines.push(`    envKey: ${entry.envKey}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Compose override (overlay): disable Caddy when the operator opts out of its TLS. */
export const CADDY_DISABLED_OVERRIDE = [
  "# Deployment compose override — version-controlled in the overlay (instance/).",
  "# Symlinked into the project dir as ./docker-compose.override.yml so",
  "# `docker compose` auto-loads it on top of the repo's docker-compose.yml.",
  "# This deployment opted out of Caddy TLS at setup time.",
  "services:",
  "  caddy:",
  "    profiles:",
  "      - disabled",
  "",
].join("\n");

const OVERRIDE_FILE = "docker-compose.override.yml";

/**
 * Symlink the overlay's compose override into the project dir so plain
 * `docker compose` auto-discovers it (Compose only auto-loads
 * ./docker-compose.override.yml). No-op if the overlay has no override.
 * Leaves a pre-existing regular file untouched.
 */
export function ensureOverrideSymlink(): void {
  const target = join("instance", OVERRIDE_FILE);
  if (!existsSync(target)) return;
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(OVERRIDE_FILE);
  } catch {
    /* link absent */
  }
  if (existing && !existing.isSymbolicLink()) {
    p.log.warn(`${OVERRIDE_FILE} already exists as a regular file — leaving it; not symlinking the overlay override.`);
    return;
  }
  if (existing) unlinkSync(OVERRIDE_FILE);
  symlinkSync(target, OVERRIDE_FILE);
  p.log.success(dim(`${OVERRIDE_FILE}`) + " → " + dim(target));
}

// ── Clack helper — bail on cancel ───────────────────────────────────────────

function required<T>(value: T | symbol): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel("Setup cancelled.");
    process.exit(0);
  }
  return value as Exclude<T, symbol>;
}

// ── Banner ──────────────────────────────────────────────────────────────────

function printBanner(): void {
  // Inner width = 46 chars between the box-drawing borders
  const W = 46;
  const pad = (text: string, styled: string) => {
    const left = Math.floor((W - text.length) / 2);
    const right = W - text.length - left;
    return gold("  │") + " ".repeat(left) + styled + " ".repeat(right) + gold("│");
  };
  const empty = gold("  │") + " ".repeat(W) + gold("│");
  const rule = "─".repeat(W);

  console.log();
  console.log(gold(`  ╭${rule}╮`));
  console.log(empty);
  console.log(pad("✦  L A S T   L I G H T  ✦", bright("✦  L A S T   L I G H T  ✦")));
  console.log(empty);
  console.log(pad("GitHub Repository Maintenance Agent", dim("GitHub Repository Maintenance Agent")));
  console.log(empty);
  console.log(gold(`  ╰${rule}╯`));
  console.log();
}

// ── Preflight ───────────────────────────────────────────────────────────────

// A checkout is recognized by its compose file — at apps/server/ in the
// monorepo layout (Phase 2), or at the root of a pre-monorepo checkout.
function isCheckout(dir: string): boolean {
  return (
    existsSync(join(dir, "apps", "server", "docker-compose.yml")) ||
    existsSync(join(dir, "docker-compose.yml"))
  );
}

function preflight(): void {
  if (!isCheckout(".")) {
    if (isCheckout("lastlight")) {
      p.log.info("Found existing lastlight/ directory — continuing setup there.");
      process.chdir("lastlight");
    } else {
      const s = p.spinner();
      s.start("Cloning nearform/lastlight ...");
      try {
        execSync("git clone https://github.com/nearform/lastlight.git lastlight", {
          stdio: "pipe",
        });
        s.stop("Repository cloned.");
      } catch {
        s.stop("Clone failed.");
        p.log.error("Failed to clone. Please clone manually:");
        p.log.info("  git clone https://github.com/nearform/lastlight.git");
        process.exit(1);
      }
      process.chdir("lastlight");
      p.log.info(`Working directory: ${dim(process.cwd())}`);
    }
  }

  try {
    execSync("docker info", { stdio: "ignore" });
  } catch {
    p.log.error("Docker is not running or not installed.");
    p.log.info("Please start Docker and re-run: " + teal("npx lastlight setup"));
    process.exit(1);
  }

  if (existsSync(join("instance", "secrets", ".env"))) {
    p.log.error(
      "instance/secrets/.env already exists. To reconfigure, remove it first: " +
        dim("rm instance/secrets/.env"),
    );
    process.exit(1);
  }
}

// ── Setup steps ─────────────────────────────────────────────────────────────

async function collectGitHubApp(): Promise<{
  appId: string;
  /** Blank when left to auto-discovery — the normal answer. */
  installationId: string;
  pemSourcePath: string;
}> {
  p.log.step(gold("GitHub App"));
  p.log.info(
    dim("Create one at ") +
    teal("https://github.com/settings/apps/new") +
    dim(" if you haven't already.")
  );

  const appId = required(
    await p.text({
      message: "GitHub App ID",
      placeholder: "123456",
      validate: (v) =>
        v && isPositiveInt(v) ? undefined : "Must be a positive integer.",
    }),
  );

  // Optional. The server discovers every installation of the App from its own
  // JWT and picks the right one per repository owner, so an App installed on
  // several accounts works with nothing configured here. Only worth answering
  // as a fallback for a locked-down network where that lookup can't run.
  const installationId = required(
    await p.text({
      message: "Installation ID (optional — press enter to auto-discover)",
      placeholder: "789012",
      defaultValue: "",
      validate: (v) =>
        !v || isPositiveInt(v) ? undefined : "Must be a positive integer (or blank).",
    }),
  ).trim();

  // Search cwd and parent for .pem files to offer as choices
  const pemCandidates: string[] = [];
  for (const dir of [process.cwd(), resolve("..")]) {
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".pem")) {
          const full = join(dir, f);
          if (isPemFile(full)) pemCandidates.push(full);
        }
      }
    } catch { /* unreadable dir */ }
  }

  let pemResolved: string;
  if (pemCandidates.length > 0) {
    const choice = required(
      await p.select({
        message: "Private key (.pem)",
        options: [
          ...pemCandidates.map((f) => ({ value: f, label: f.replace(process.env.HOME || "", "~") })),
          { value: "__other__", label: dim("Enter a different path...") },
        ],
      }),
    ) as string;

    if (choice === "__other__") {
      const manual = required(
        await p.text({
          message: "Path to private key (.pem)",
          validate: (v) => {
            if (!v) return "Enter a file path.";
            return resolvePem(v) ? undefined : "File not found or not a valid PEM.";
          },
        }),
      );
      pemResolved = resolvePem(manual as string)!;
    } else {
      pemResolved = choice;
    }
  } else {
    const manual = required(
      await p.text({
        message: "Path to private key (.pem)",
        placeholder: "~/downloads/your-app.private-key.pem",
        validate: (v) => {
          if (!v) return "Enter a file path.";
          return resolvePem(v) ? undefined : "File not found or not a valid PEM.";
        },
      }),
    );
    pemResolved = resolvePem(manual as string)!;
  }

  return {
    appId: appId as string,
    installationId: installationId as string,
    pemSourcePath: pemResolved,
  };
}

/**
 * Choose the GitHub integration tier. `app` is the full agent (webhooks +
 * repo-write); `pat` is a read-only, CLI-driven setup that's far easier to
 * stand up (just a token); `chat` skips GitHub entirely.
 */
async function collectMode(): Promise<"app" | "pat" | "chat"> {
  p.log.step(gold("GitHub integration"));
  return required(
    await p.select({
      message: "How should Last Light connect to GitHub?",
      options: [
        { value: "app", label: "Full GitHub App", hint: "webhooks + repo-write; the complete agent" },
        { value: "pat", label: "Personal Access Token", hint: "read-only, CLI-driven; no webhook/App setup" },
        { value: "chat", label: "Chat-only (no GitHub)", hint: "just the CLI chat + dashboard" },
      ],
      initialValue: "app",
    }),
  ) as "app" | "pat" | "chat";
}

/** Collect a read-only Personal Access Token for `pat` mode. */
async function collectPat(): Promise<string> {
  p.log.step(gold("GitHub token"));
  p.log.info(
    dim("Create a fine-grained token (read-only is safest) at ") +
    teal("https://github.com/settings/personal-access-tokens/new") +
    dim(". Grant read access to the repos you'll manage."),
  );
  return required(
    await p.text({
      message: "GitHub Personal Access Token",
      placeholder: "github_pat_… or ghp_…",
      validate: (v) => (v && v.trim().length > 0 ? undefined : "Enter a token."),
    }),
  ) as string;
}

async function collectDomain(): Promise<{ domain: string; useCaddy: boolean }> {
  p.log.step(gold("Domain & TLS"));

  const domain = required(
    await p.text({
      message: "Your domain",
      placeholder: "lastlight.example.com",
      validate: (v) =>
        v && v.length > 0 && v.includes(".")
          ? undefined
          : "Enter a valid domain name.",
    }),
  );

  const useCaddy = required(
    await p.confirm({
      message: "Use Caddy for automatic TLS?",
      initialValue: true,
    }),
  );

  p.log.info(`Webhook URL: ${teal(`https://${domain}/webhook`)}`);

  return { domain: domain as string, useCaddy: useCaddy as boolean };
}

/** Parse a free-text list of `owner/repo` entries (comma/space/newline separated). */
export function parseManagedRepos(input: string): string[] {
  const seen = new Set<string>();
  for (const tok of input.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean)) {
    if (/^[^/\s]+\/[^/\s]+$/.test(tok)) seen.add(tok);
  }
  return [...seen];
}

async function collectManagedRepos(): Promise<string[]> {
  p.log.step(gold("Managed repositories"));
  p.log.info(dim("Repos the bot will operate on. Install the GitHub App on each. Add more later in instance/config.yaml."));

  const raw = required(
    await p.text({
      message: "Managed repos (owner/repo, space- or comma-separated)",
      placeholder: "your-org/repo-one your-org/repo-two",
      validate: (v) => {
        if (!v || !v.trim()) return undefined; // allow empty — can fill in later
        return parseManagedRepos(v).length > 0 ? undefined : "Use owner/repo form, e.g. acme/widgets.";
      },
    }),
  );

  const repos = parseManagedRepos((raw as string) || "");
  if (repos.length === 0) {
    p.log.warn("No managed repos set — the bot won't act until you add some to instance/config.yaml.");
  } else {
    p.log.success(`Managing ${repos.length} repo${repos.length === 1 ? "" : "s"}: ${dim(repos.join(", "))}`);
  }
  return repos;
}

/**
 * Where the deployment keeps its state.
 *
 * SQLite is the default and writes NOTHING — no `DATABASE_URL` line and no
 * `database:` block. That absence is the contract: the slot resolves to `file:`
 * + the `DB_PATH` / `$STATE_DIR` path at boot, so an emitted
 * `DATABASE_URL=file:./data/lastlight.db` would silently PIN a path that
 * `STATE_DIR` is supposed to be able to move. It is also what keeps every
 * `.env` written by an older wizard working untouched.
 */
async function collectDatabase(): Promise<{ url?: string }> {
  p.log.step(gold("State database"));

  const choice = required(
    await p.select({
      message: "Where should Last Light keep its state?",
      initialValue: "sqlite",
      options: [
        {
          value: "sqlite",
          label: `SQLite ${dim("(recommended)")}`,
          hint: "a file in the agent-data volume — nothing to run",
        },
        {
          value: "postgres",
          label: "External Postgres",
          hint: "you supply the server — managed, self-hosted, or Neon",
        },
      ],
    }),
  ) as string;

  if (choice !== "postgres") {
    p.log.success(`State: ${teal("SQLite")} ${dim("(data/lastlight.db in the agent volume)")}`);
    return {};
  }

  // Loop until the operator has a URL they are happy with. Returning `{}` at
  // any point falls back to SQLite, which writes nothing — so "I got this
  // wrong, let me out" always has an answer that leaves no half-configuration
  // behind.
  let url = "";
  for (;;) {
    url = required(
      await p.text({
        message: "DATABASE_URL",
        placeholder: "postgres://user:pass@host:5432/lastlight",
        initialValue: url,
        validate: (v) =>
          isPostgresUrl(v ?? "")
            ? undefined
            : "Must be a postgres:// URL. Choose SQLite to use a file instead.",
      }),
    ) as string;

    // Reported, never asked: `resolvePgDriver` reads it off the host, and a
    // second prompt buys nothing an operator can answer better than the host can.
    const driver = resolvePgDriver(url);
    p.log.info(
      driver === "neon"
        ? `Driver: ${teal("neon")} ${dim("(detected from the *.neon.tech host — serverless WebSocket pool)")}`
        : `Driver: ${teal("pg")} ${dim("(node-postgres; set DATABASE_DRIVER=neon by hand for Neon behind a custom domain)")}`,
    );

    const outcome = await confirmReachable(url);
    if (outcome === "keep") return { url };
    if (outcome === "sqlite") {
      p.log.success(`State: ${teal("SQLite")} ${dim("(data/lastlight.db in the agent volume)")}`);
      return {};
    }
    // "edit" loops with the current value pre-filled; "retry" re-probes it.
  }
}

/**
 * Dial the host:port before moving on.
 *
 * A wrong `DATABASE_URL` is strictly worse than the other things this wizard
 * validates, because it surfaces as a container that boots and dies at the
 * "Build and launch" step several minutes later, long after the context is
 * gone. A bare TCP connect catches the common mistakes — typo'd host, wrong
 * port, closed firewall — and is all the CLI can honestly do: `packages/cli`
 * must never import `pg` (a dep-cruiser gate), and running the real probe
 * inside the agent image is not available here because the image has not been
 * built yet on a first install. `lastlight server db check` is the full probe,
 * and it exists precisely because this one stops at the transport.
 *
 * A failure OFFERS to continue rather than aborting — a firewall rule the
 * operator is about to add is a legitimate reason to proceed — but "continue"
 * has to be CHOSEN. Returning "keep" by default would write a URL the operator
 * just declined into `secrets/.env`, and they would meet it again as a
 * container that will not boot.
 */
type ReachOutcome = "keep" | "retry" | "edit" | "sqlite";

async function confirmReachable(url: string): Promise<ReachOutcome> {
  const endpoint = parsePgEndpoint(url);
  if (!endpoint) return "keep";
  const spinner = p.spinner();
  spinner.start(`Reaching ${endpoint.host}:${endpoint.port}`);
  const reachable = await tcpProbe(endpoint.host, endpoint.port);
  if (reachable) {
    spinner.stop(`${endpoint.host}:${endpoint.port} is reachable`);
    p.log.info(
      dim("Credentials and the database name aren't checked here — run ") +
        teal("lastlight server db check") +
        dim(" after the build for the full probe."),
    );
    return "keep";
  }
  spinner.stop(`Could not reach ${endpoint.host}:${endpoint.port}`);
  return required(
    await p.select({
      message: "What now?",
      initialValue: "edit",
      options: [
        { value: "edit", label: "Enter a different URL" },
        { value: "retry", label: "Try again", hint: "the server may still be starting" },
        {
          value: "keep",
          label: "Use it anyway",
          hint: "correct if you're about to open a firewall rule",
        },
        { value: "sqlite", label: "Use SQLite instead", hint: "writes no database config at all" },
      ],
    }),
  ) as ReachOutcome;
}

/** Resolves true if a TCP connection opens within the timeout. Never throws. */
function tcpProbe(host: string, port: number, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

/**
 * Result of the step-4 model+key collector. The wizard picks a provider from
 * the shared registry (`src/providers.ts`), then asks for the model id and
 * the provider's API key. The key is returned tagged with the env var name
 * the runtime expects, so `buildEnvContent()` can serialise the right line.
 */
async function collectModelAndKey(): Promise<{
  model: string;
  /** Undefined for OAuth (subscription-login) providers — they use auth.json, not an env key. */
  providerApiKey: { envKey: string; value: string } | undefined;
  /** Set only when the operator pointed a provider at their own gateway (issue #373). */
  providers?: ProviderOverrides;
}> {
  p.log.step(gold("Model provider"));
  p.log.info(
    dim("agentic-pi (pi-ai) is provider-agnostic and supports 15+ providers — ") +
    dim("Anthropic, OpenAI, Google, Mistral, Groq, Cerebras, xAI, Hugging Face, ") +
    dim("Moonshot, NVIDIA, Fireworks, Together, DeepSeek, Z.AI, OpenRouter, …"),
  );

  // Provider picker — the registry is the single source of truth. Order is
  // intentional: Anthropic (default) → OpenAI → Google → the rest grouped by
  // family. The "custom" escape hatch lets the user enter any `provider/model`
  // string pi-ai accepts even if we haven't surfaced a register entry.
  const defaultPrefix = "anthropic";
  const providerChoice = required(
    await p.select({
      message: `Provider ${dim("(model spec prefix)")}`,
      initialValue: defaultPrefix,
      options: [
        // Render every registered provider; the option value is the prefix.
        ...PROVIDERS.map((spec) => ({
          value: spec.prefix,
          label:
            spec.prefix === defaultPrefix
              ? `${spec.displayName} ${dim("(default)")}`
              : spec.displayName,
          hint: spec.prefix,
        })),
        // OAuth (subscription-login) providers — no API key; the user logs in
        // separately via `lastlight oauth login`. Value tagged `oauth:<id>`.
        ...OAUTH_PROVIDERS.map((o) => ({
          value: `oauth:${o.id}`,
          label: `${o.displayName} ${dim("(OAuth login)")}`,
          hint: o.modelPrefix,
        })),
        // A self-hosted / corporate LLM gateway, or any OpenAI- or
        // Anthropic-compatible endpoint that isn't in the registry at all
        // (issue #373). Writes a `providers:` block into the overlay.
        { value: "__gateway__", label: "Self-hosted / gateway endpoint", hint: "OpenAI- or Anthropic-compatible" },
        { value: "__custom__", label: dim("Enter a custom provider/model...") },
      ],
    }),
  ) as string;

  // OAuth branch: no API key. Pick a model id, return a key-less result, and
  // remind the user to run the login after setup (the browser flow writes
  // auth.json, not the .env this wizard produces).
  if (providerChoice.startsWith("oauth:")) {
    const oauth = oauthProviderById(providerChoice.slice("oauth:".length))!;
    const sampleId = oauth.sampleModel.slice(oauth.sampleModel.indexOf("/") + 1);
    const customModelId = required(
      await p.text({
        message: `Model id for ${oauth.displayName} ${dim("(provider prefix added automatically)")}`,
        placeholder: sampleId,
        defaultValue: sampleId,
        validate: (v) =>
          !v || !v.trim() || /^[A-Za-z0-9][\w/.-]*$/.test(v)
            ? undefined
            : "Use the model id (e.g. gpt-5.4).",
      }),
    ) as string;
    const model = `${oauth.modelPrefix}/${(customModelId || sampleId).trim()}`;
    p.log.success(`Model: ${teal(model)} — auth: ${dim("OAuth (subscription login)")}`);
    p.note(
      `After setup finishes, log in on this host:\n\n  ${teal(`lastlight oauth login ${oauth.id}`)}\n\n` +
        (oauth.sandboxEnvVar
          ? dim("Works for chat and sandbox workflows.")
          : dim("Chat only — sandbox workflows can't use this provider (no env-token route).")),
      "One more step",
    );
    return { model, providerApiKey: undefined };
  }

  if (providerChoice === "__gateway__") return await collectGatewayProvider();

  let spec: ProviderSpec;
  let modelId: string;
  if (providerChoice === "__custom__") {
    const raw = required(
      await p.text({
        message: "provider/model",
        placeholder: "openai/gpt-5.3-codex or anthropic/claude-…",
        validate: (v) => {
          if (!v || !/^[a-z][\w-]*\//.test(v)) {
            return "Format must be provider/model (e.g. openai/gpt-5.3-codex).";
          }
          const prefix = v.split("/")[0].toLowerCase();
          if (!providerByPrefix(prefix)) {
            return (
              `Unknown provider prefix "${prefix}". Registered providers: ` +
              PROVIDERS.map((s) => s.prefix).join(", ")
            );
          }
          return undefined;
        },
      }),
    ) as string;
    const slashIdx = raw.indexOf("/");
    const prefix = raw.slice(0, slashIdx).toLowerCase();
    spec = providerByPrefix(prefix)!;
    modelId = raw.slice(slashIdx + 1);
  } else {
    spec = providerByPrefix(providerChoice)!;
    // Default to the canonical primary model for this provider (the user can
    // override in the next prompt).
    modelId = spec.sampleModel;
    const customModelId = required(
      await p.text({
        message: `Model id for ${spec.displayName} ${dim("(provider prefix is added automatically)")}`,
        placeholder: spec.sampleModel,
        defaultValue: spec.sampleModel,
        validate: (v) => {
          if (!v || !v.trim()) return undefined; // accept the default on Enter
          // The user enters the model id without the provider prefix; keep
          // OpenRouter's nested `vendor/model` tail legal.
          return /^[A-Za-z0-9][\w/.-]*$/.test(v) ? undefined : "Use the model id (e.g. claude-sonnet-5-5 or anthropic/claude-sonnet-4.5 for OpenRouter).";
        },
      }),
    ) as string;
    modelId = (customModelId || spec.sampleModel).trim();
  }

  const model = `${spec.prefix}/${modelId}`;

  // Provider-specific API key. We surface the right env var name + a
  // known-prefix hint; validation is loose (the upstream will reject a wrong
  // key with a clear error, so we don't gate the install on shape alone).
  const keyPlaceholder = spec.keyPrefix ? `${spec.keyPrefix}…` : "paste your key";
  const key = required(
    await p.text({
      message: spec.envKey,
      placeholder: keyPlaceholder,
      validate: (v) => {
        if (!v || !v.trim()) return "Enter a non-empty API key.";
        if (spec.keyPrefix && !v.startsWith(spec.keyPrefix)) {
          return `Keys for ${spec.displayName} usually start with "${spec.keyPrefix}". Paste yours to override.`;
        }
        return undefined;
      },
    }),
  ) as string;

  p.log.success(`Model: ${teal(model)} — key: ${dim(spec.envKey)}`);
  return { model, providerApiKey: { envKey: spec.envKey, value: key.trim() } };
}

/**
 * The gateway branch of the provider picker (issue #373): point the model calls
 * at a self-hosted or corporate endpoint instead of a vendor.
 *
 * Two cases, and the question that separates them is whether the gateway speaks
 * *as* a provider Last Light already knows:
 *
 *   - **fronting a known provider** — the gateway proxies e.g. Anthropic. Pick
 *     that prefix and only the URL moves; models, request shape and key env var
 *     are inherited, and model ids stay the vendor's.
 *   - **its own provider** — a new prefix, so the API family and the key's env
 *     var have to be stated. This is the case for a local llama.cpp / vLLM /
 *     LiteLLM endpoint that isn't pretending to be anyone.
 *
 * The URL is validated here with the same function the server uses at boot, so
 * a mistake surfaces in the wizard rather than as a failed first workflow.
 */
async function collectGatewayProvider(): Promise<{
  model: string;
  providerApiKey: { envKey: string; value: string } | undefined;
  providers?: ProviderOverrides;
}> {
  p.log.info(
    dim("A gateway gives you central spend accounting, key custody, rate limiting and audit. ") +
    dim("Last Light only needs its base URL and which API dialect it speaks."),
  );

  const fronting = required(
    await p.select({
      message: "Does the gateway front a provider Last Light already knows?",
      initialValue: "known",
      options: [
        { value: "known", label: "Yes — it proxies a known provider", hint: "anthropic, openai, …" },
        { value: "custom", label: "No — it's its own provider", hint: "self-hosted, Azure/Bedrock-fronted, …" },
      ],
    }),
  ) as string;

  let prefix: string;
  let api: "openai-completions" | "anthropic-messages";
  let envKey: string;
  let keyPrefixHint: string | undefined;
  if (fronting === "known") {
    prefix = required(
      await p.select({
        message: "Which provider does it speak as?",
        initialValue: "anthropic",
        options: PROVIDERS.map((s) => ({ value: s.prefix, label: s.displayName, hint: s.prefix })),
      }),
    ) as string;
    const base = providerByPrefix(prefix)!;
    api = base.api;
    envKey = base.envKey;
    keyPrefixHint = base.keyPrefix;
  } else {
    prefix = (required(
      await p.text({
        message: `Provider name ${dim("(the prefix in provider/model — lowercase)")}`,
        placeholder: "acme",
        validate: (v) =>
          v && /^[a-z0-9][a-z0-9._-]*$/.test(v.trim())
            ? undefined
            : "Lowercase letters, digits, \".\", \"-\" and \"_\" only (e.g. acme).",
      }),
    ) as string).trim();
    api = required(
      await p.select({
        message: "Which API dialect does it speak?",
        initialValue: "openai-completions",
        options: [
          { value: "openai-completions", label: "OpenAI chat completions", hint: "/chat/completions — the common one" },
          { value: "anthropic-messages", label: "Anthropic messages", hint: "/messages" },
        ],
      }),
    ) as "openai-completions" | "anthropic-messages";
    const suggestedEnvKey = defaultProviderEnvKey(prefix);
    envKey = ((required(
      await p.text({
        message: `Env var holding its API key ${dim("(stored in secrets/.env)")}`,
        placeholder: suggestedEnvKey,
        defaultValue: suggestedEnvKey,
        validate: (v) =>
          !v || !v.trim() || /^[A-Z][A-Z0-9_]*$/.test(v.trim())
            ? undefined
            : "Use an UPPER_SNAKE_CASE env var name.",
      }),
    ) as string) || suggestedEnvKey).trim();
  }

  const baseUrl = ((required(
    await p.text({
      message: `Base URL ${dim("(without /chat/completions or /messages)")}`,
      placeholder: "https://gateway.internal/v1",
      validate: (v) => {
        if (!v || !v.trim()) return "Enter the gateway's base URL.";
        try {
          normalizeProviderBaseUrl(v, { prefix });
          return undefined;
        } catch (err) {
          // Same validation the server applies at boot — https, or loopback.
          return err instanceof Error ? err.message : String(err);
        }
      },
    }),
  ) as string)).trim();

  const modelId = ((required(
    await p.text({
      message: `Model id ${dim("(as the gateway names it; the prefix is added automatically)")}`,
      placeholder: fronting === "known" ? providerByPrefix(prefix)!.sampleModel : "my-model",
      validate: (v) =>
        v && v.trim() && /^[A-Za-z0-9][\w/.:-]*$/.test(v.trim()) ? undefined : "Enter the model id.",
    }),
  ) as string)).trim();

  const key = ((required(
    await p.text({
      message: envKey,
      placeholder: keyPrefixHint ? `${keyPrefixHint}…` : "paste the key the gateway expects",
      validate: (v) => (v && v.trim() ? undefined : "Enter a non-empty API key."),
    }),
  ) as string)).trim();

  const model = `${prefix}/${modelId}`;
  const override = fronting === "known"
    ? { baseUrl: normalizeProviderBaseUrl(baseUrl, { prefix }) }
    : { baseUrl: normalizeProviderBaseUrl(baseUrl, { prefix }), api, envKey, fastModel: modelId };
  p.log.success(`Model: ${teal(model)} via ${teal(override.baseUrl)} — key: ${dim(envKey)}`);
  p.note(
    `The endpoint goes in ${teal("instance/config.yaml")} under ${teal("providers:")} — it is routing, not a\n` +
      `secret, so it is safe to commit. The key stays in ${teal("instance/secrets/.env")}.\n\n` +
      dim("The sandbox egress firewall follows the URL automatically. A gateway on\n") +
      dim("localhost or a private IP is only reachable from the in-process sandbox\n") +
      dim("backends (gondolin / none — local development only), where the model call runs on the host."),
    "Gateway endpoint",
  );
  return { model, providerApiKey: { envKey, value: key }, providers: { [prefix]: override } };
}

/**
 * The shortest admin password the server boots with — the server's
 * `MIN_ADMIN_PASSWORD_LENGTH` (apps/server/src/admin/admin-secret.ts); the CLI
 * has no edge to core, so the number is repeated here.
 */
export const MIN_ADMIN_PASSWORD_LENGTH = 16;

/** The wizard's check on an entered admin password: an error message, or undefined. */
export function adminPasswordError(value: string | undefined): string | undefined {
  return value && value.length >= MIN_ADMIN_PASSWORD_LENGTH
    ? undefined
    : `Must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`;
}

async function collectAdminPassword(): Promise<string | undefined> {
  p.log.step(gold("Admin Dashboard"));

  // The server refuses every admin and /api request while no login method is
  // configured, and this wizard sets up no OAuth — so a password is the only
  // login it can give the dashboard, and skipping it needs a second yes.
  const wantPassword = required(
    await p.confirm({
      message: "Set an admin dashboard password?",
      initialValue: true,
    }),
  );
  if (!wantPassword) {
    p.log.warn(
      "With no login method, the dashboard and API refuse every request until you set\n" +
        `${teal("ADMIN_PASSWORD")} or Slack/GitHub OAuth in ${teal("instance/secrets/.env")} and restart the agent.`,
    );
    const skip = required(
      await p.confirm({
        message: "Continue without a password?",
        initialValue: false,
      }),
    );
    if (skip) return undefined;
  }

  const password = required(
    await p.password({
      message: "Admin password",
      validate: adminPasswordError,
    }),
  );

  return password as string;
}

async function collectSlack(): Promise<{
  botToken?: string;
  appToken?: string;
  deliveryChannel?: string;
  allowedUsers?: string;
}> {
  p.log.step(gold("Slack") + dim(" (optional)"));

  const wantSlack = required(
    await p.confirm({
      message: "Enable Slack integration?",
      initialValue: false,
    }),
  );
  if (!wantSlack) return {};

  const botToken = required(
    await p.text({
      message: "SLACK_BOT_TOKEN",
      placeholder: "xoxb-...",
      validate: (v) =>
        v && isSlackBotToken(v) ? undefined : "Must start with xoxb-",
    }),
  ) as string;

  const appToken = required(
    await p.text({
      message: "SLACK_APP_TOKEN",
      placeholder: "xapp-...",
      validate: (v) =>
        v && isSlackAppToken(v) ? undefined : "Must start with xapp-",
    }),
  ) as string;

  const deliveryChannel = required(
    await p.text({
      message: "Delivery channel ID",
      placeholder: "C0123456789 (press Enter to skip)",
      defaultValue: "",
    }),
  ) as string;

  const allowedUsers = required(
    await p.text({
      message: "Allowed user IDs",
      placeholder: "U0123,U0456 (press Enter to skip)",
      defaultValue: "",
    }),
  ) as string;

  return {
    botToken,
    appToken,
    deliveryChannel: deliveryChannel || undefined,
    allowedUsers: allowedUsers || undefined,
  };
}

/**
 * Create the secrets directory 0700 (its parents keep the default mode, as the
 * rest of the overlay is not secret), or tighten an existing one to 0700.
 */
export function ensureSecretsDir(dir: string): void {
  mkdirSync(dirname(dir), { recursive: true });
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  chmodSync(dir, 0o700);
}

/**
 * Write a secret file that is 0600 before any content reaches it: a new file
 * is created 0600 (the umask can only remove bits), an existing one is
 * tightened through its descriptor before it is truncated and rewritten. A
 * symlink at the path is refused rather than followed.
 */
export function writeSecretFile(path: string, content: string | Buffer): void {
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function writeConfig(config: SetupConfig): void {
  p.log.step(gold("Writing config"));

  const secretsDir = join("instance", "secrets");
  try {
    ensureSecretsDir(secretsDir);
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "EACCES") {
      p.log.error("Permission denied creating instance/secrets/ directory.");
      process.exit(1);
    }
    throw err;
  }

  // Secrets → instance/secrets/ (mounted at /app/instance, never committed/baked).
  // Only `app` mode has a PEM to copy.
  const hasPem = !!config.pemSourcePath;
  if (config.pemSourcePath) {
    writeSecretFile(join(secretsDir, "app.pem"), readFileSync(config.pemSourcePath));
  }

  writeSecretFile(join(secretsDir, ".env"), buildEnvContent(config));

  // Overlay config + .gitignore so instance/ can become a private repo.
  writeFileSync(join("instance", "config.yaml"), buildOverlayConfig(config), { encoding: "utf8" });
  if (!existsSync(join("instance", ".gitignore"))) {
    writeFileSync(join("instance", ".gitignore"), OVERLAY_GITIGNORE, { encoding: "utf8" });
  }

  // Opted out of Caddy → disable it via an overlay compose override.
  const overlayOverride = join("instance", OVERRIDE_FILE);
  if (!config.useCaddy && !existsSync(overlayOverride)) {
    writeFileSync(overlayOverride, CADDY_DISABLED_OVERRIDE, { encoding: "utf8" });
  }
  // Symlink the overlay override (generated above, or pre-existing from a
  // cloned overlay) into the project dir so `docker compose` auto-loads it.
  ensureOverrideSymlink();

  p.log.success(
    (hasPem ? dim("instance/secrets/app.pem") + " copied " + dim("(mode 600)") + "\n  " : "") +
    dim("instance/secrets/.env") + " written " + dim("(mode 600)") + "\n" +
    "  " + dim("instance/config.yaml") + " written " + dim(`(${config.managedRepos.length} managed repo${config.managedRepos.length === 1 ? "" : "s"})`)
  );
}


async function dockerBuildAndLaunch(): Promise<void> {
  p.log.step(gold("Docker"));

  const wantLaunch = required(
    await p.confirm({
      message: "Build and launch Last Light now?",
      initialValue: true,
    }),
  );

  if (!wantLaunch) {
    p.log.info("When ready, run: " + teal("lastlight server start"));
    return;
  }

  // Delegate to the canonical deploy flow (`lastlight server update`) instead
  // of re-implementing build/launch here. It builds the agent + sandbox-base +
  // sandbox + sandbox-qa images, brings the stack up, restarts the egress sidecars, and
  // health-checks — all with inherited stdio so the user sees live progress
  // (docker build layers) rather than a silent spinner. The checkout is already
  // current and the overlay was just written, so skip the git pulls.
  await serverUpdate({ home: process.cwd(), core: false, overlay: false, build: true });
}

function printSummary(mode: "app" | "pat" | "chat", domain: string, webhookSecret?: string): void {
  console.log();
  console.log(gold("  ┌──────────────────────────────────────────────┐"));
  console.log(gold("  │") + bright("  Setup complete!                              ") + gold("│"));
  console.log(gold("  └──────────────────────────────────────────────┘"));
  console.log();
  if (mode === "app") {
    console.log("  " + dim("Webhook URL   ") + teal(`https://${domain}/webhook`));
  }
  console.log("  " + dim("Dashboard     ") + teal(`https://${domain}/admin`));
  console.log();
  if (mode === "app" && webhookSecret) {
    console.log("  " + orange("Paste this WEBHOOK_SECRET into your GitHub App settings:"));
    console.log("  " + bright(webhookSecret));
    console.log();
  }
  console.log("  " + dim("Next steps:"));
  console.log("  " + dim("  • Tune ") + teal("instance/config.yaml") + dim(" (managed repos, models, overrides), then ") + teal("docker compose restart agent"));
  console.log("  " + dim("  • Push later edits to your overlay repo, then ") + teal("lastlight server restart agent"));
  if (mode === "app") {
    console.log("  " + dim("  • Verify webhook delivery in GitHub App settings"));
  } else if (mode === "pat") {
    console.log("  " + dim("  • Trigger read-only workflows from the CLI: ") + teal("lastlight triage owner/repo"));
  } else {
    console.log("  " + dim("  • Chat with the bot: ") + teal("lastlight chat"));
  }
  console.log("  " + dim("  • Check logs: ") + teal("docker compose logs -f") + dim(" (or docker-compose)"));
  console.log();
}

// ── Main entry point ─────────────────────────────────────────────────────────

export async function runSetup(): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error("Error: setup must be run interactively (stdin must be a TTY).");
    process.exit(1);
  }

  printBanner();

  p.intro(dim("This wizard will configure Last Light on your server."));

  preflight();

  const mode = await collectMode();

  // GitHub auth — collected per mode. `app` needs App id/installation/PEM +
  // a webhook secret; `pat` needs just a token; `chat` needs nothing.
  let appId: string | undefined;
  let installationId: string | undefined;
  let pemSourcePath: string | undefined;
  let webhookSecret: string | undefined;
  let githubToken: string | undefined;
  if (mode === "app") {
    ({ appId, installationId, pemSourcePath } = await collectGitHubApp());
    webhookSecret = randomBytes(32).toString("hex");
  } else if (mode === "pat") {
    githubToken = await collectPat();
  }
  const adminSecret = randomBytes(32).toString("hex");
  p.log.success(
    "Secrets auto-generated " +
      dim(mode === "app" ? "(WEBHOOK_SECRET + ADMIN_SECRET)" : "(ADMIN_SECRET)"),
  );

  const { domain, useCaddy } = await collectDomain();
// Managed repos are meaningful for App + PAT; chat-only has no repos to manage.
  const managedRepos = mode === "chat" ? [] : await collectManagedRepos();
  // Infrastructure questions before model questions, matching the order above.
  const { url: databaseUrl } = await collectDatabase();
  const { model, providerApiKey, providers } = await collectModelAndKey();
  const adminPassword = await collectAdminPassword();
  const { botToken, appToken, deliveryChannel, allowedUsers } = await collectSlack();

  const config: SetupConfig = {
    mode,
    GITHUB_APP_ID: appId,
    GITHUB_APP_INSTALLATION_ID: installationId,
    WEBHOOK_SECRET: webhookSecret,
    GITHUB_TOKEN: githubToken,
    ADMIN_SECRET: adminSecret,
    DOMAIN: domain,
    LASTLIGHT_MODEL: model,
    providerApiKey,
    providers,
    ADMIN_PASSWORD: adminPassword,
    SLACK_BOT_TOKEN: botToken,
    SLACK_APP_TOKEN: appToken,
    SLACK_DELIVERY_CHANNEL: deliveryChannel,
    SLACK_ALLOWED_USERS: allowedUsers,
    useCaddy,
    pemSourcePath,
    managedRepos,
    DATABASE_URL: databaseUrl,
  };

  writeConfig(config);

  // Offer to version the freshly-scaffolded overlay + create a private GitHub repo.
  p.log.step(gold("Version overlay"));
  await bootstrapOverlayRepo(resolve("instance"), { gh: await detectGh() });

  await dockerBuildAndLaunch();

  p.outro(gold("Last Light is ready."));
  printSummary(mode, domain, webhookSecret);
}
