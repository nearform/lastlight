import { execFileSync } from "child_process";
import { GITHUB_EXTRAHEADER_KEY, githubExtraheaderValue } from "../../sandbox/git-http-auth.js";
import { logger } from "../../logging/logger.js";
import { appJwt } from "./app-jwt.js";

const log = logger("git-auth");

export type GitHubPermissionLevel = "read" | "write";

/**
 * Subset of GitHub App installation-token permissions supported by Last Light.
 * A profile's `permissions` object scopes the minted token to exactly its keys.
 */
export type GitHubTokenPermissions = Partial<{
  contents: GitHubPermissionLevel;
  issues: GitHubPermissionLevel;
  pull_requests: GitHubPermissionLevel;
  workflows: GitHubPermissionLevel;
  metadata: GitHubPermissionLevel;
}>;

/**
 * Whether to write the bot identity + `http.extraheader` auth to the user's
 * GLOBAL git config (`~/.gitconfig`). Defaults to **false** — the harness
 * still mints installation tokens and forwards them to sandboxes via the
 * `GIT_TOKEN` env var, where the harness sets a github.com-scoped
 * `http.extraheader` through `GIT_CONFIG_*` (see `agentGitIdentityEnv` /
 * `src/sandbox/git-http-auth.ts`). The host's `~/.gitconfig` is left
 * untouched.
 *
 * Set `LASTLIGHT_WRITE_GLOBAL_GIT=1` only when the harness itself runs git
 * commands against your real filesystem (e.g. a non-sandboxed direct
 * execution path). Production Docker doesn't need this — the sandbox git
 * picks up the extraheader from the ambient env.
 *
 * `LASTLIGHT_LOCAL_DEV=1` is accepted as a compat alias for the inverse
 * (legacy meaning: "skip global writes") and silently ignored; that is
 * now the default. The flag is harmless if left in place but the
 * intentional opt-in is `LASTLIGHT_WRITE_GLOBAL_GIT=1`.
 */
function shouldWriteGlobalGitConfig(): boolean {
  return process.env.LASTLIGHT_WRITE_GLOBAL_GIT === "1";
}

/**
 * Mint a GitHub App installation token; OPTIONALLY also write the bot
 * identity + a github.com-scoped `http.extraheader` to the user's global git
 * config.
 *
 * The default is to leave `~/.gitconfig` alone — every agent run happens
 * inside a Docker sandbox where the harness sets a github.com-scoped
 * `http.extraheader` via `GIT_CONFIG_*` env. The harness process itself does
 * not need git credentials for normal operation.
 *
 * Set `LASTLIGHT_WRITE_GLOBAL_GIT=1` only if you have a non-sandboxed
 * code path that needs the harness user to be able to push as the bot.
 */
export async function configureGitAuth(config: {
  appId: string;
  privateKeyPath: string;
  installationId: string;
  /** Resolved bot login incl. the `[bot]` suffix (e.g. `last-light[bot]`). */
  botLogin?: string;
  /**
   * Optional repository-name allowlist for the minted installation token.
   * Names are repo names within the installation owner (e.g. ["lastlight"]).
   */
  repositories?: string[];
  /** Optional per-token permission downscoping. */
  permissions?: GitHubTokenPermissions;
  /** REST base URL override (test seam — see `LastLightConfig.githubApp.baseUrl`). */
  baseUrl?: string;
}): Promise<{ token: string; expiresAt: string }> {
  const token = await getInstallationToken(config);

  if (!shouldWriteGlobalGitConfig()) {
    log.info(
      "Minted GitHub App token — global git config left untouched; sandboxes receive the token " +
        "via GIT_TOKEN + a GIT_CONFIG_* http.extraheader (set LASTLIGHT_WRITE_GLOBAL_GIT=1 to also " +
        "write ~/.gitconfig)",
      { expiresAt: token.expiresAt },
    );
    return token;
  }

  // Opt-in path: set a github.com-scoped `http.extraheader` in the global git
  // config so the harness user's git can push as the bot. No token in a URL,
  // no credentials file — the value is a Basic auth header, argv-passed (no
  // shell interpolation).
  execGit(["config", "--global", GITHUB_EXTRAHEADER_KEY, githubExtraheaderValue(token.token)]);

  const botLogin = config.botLogin || "last-light[bot]";
  execGit(["config", "--global", "user.name", botLogin]);
  execGit(["config", "--global", "user.email", `${botLogin}@users.noreply.github.com`]);

  log.info("Configured GLOBAL git with GitHub App token via http.extraheader", { expiresAt: token.expiresAt });

  return token;
}

/**
 * Mint a fresh installation token. Same opt-in rule as configureGitAuth:
 * `LASTLIGHT_WRITE_GLOBAL_GIT=1` is required before this rotates the
 * credential helper in the user's `~/.gitconfig`. Otherwise the token is
 * just returned (executor.ts forwards it to the sandbox via env).
 */
export async function refreshGitAuth(config: {
  appId: string;
  privateKeyPath: string;
  installationId: string;
  /**
   * Optional repository-name allowlist for the minted installation token.
   * Names are repo names within the installation owner (e.g. ["lastlight"]).
   */
  repositories?: string[];
  /** Optional per-token permission downscoping. */
  permissions?: GitHubTokenPermissions;
  /** REST base URL override (test seam — see `LastLightConfig.githubApp.baseUrl`). */
  baseUrl?: string;
}): Promise<{ token: string; expiresAt: string }> {
  const token = await getInstallationToken(config);

  if (!shouldWriteGlobalGitConfig()) {
    return token;
  }

  // Rewrite the github.com-scoped extraheader with the fresh token
  // (idempotent — safe to call standalone).
  execGit(["config", "--global", GITHUB_EXTRAHEADER_KEY, githubExtraheaderValue(token.token)]);

  log.info("Refreshed token in GLOBAL git config via http.extraheader", { expiresAt: token.expiresAt });
  return token;
}

/**
 * Revoke an installation token (`DELETE /installation/token`, authenticated
 * by the token itself), so a copy taken during a phase stops working when
 * the phase ends rather than when GitHub expires it (about an hour). Best
 * effort: answers whether GitHub accepted it, never throws. Skipped (false)
 * under `LASTLIGHT_WRITE_GLOBAL_GIT=1`, where the token was also written into
 * the global git config the harness user relies on.
 */
export async function revokeInstallationToken(token: string, opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): Promise<boolean> {
  if (!token || shouldWriteGlobalGitConfig()) return false;
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${(opts.baseUrl ?? "https://api.github.com").replace(/\/+$/, "")}/installation/token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    // 401: already expired or revoked — the end state holds.
    if (res.ok || res.status === 401) return true;
    log.warn("Could not revoke a phase token", { status: res.status });
    return false;
  } catch (err) {
    log.warn("Could not revoke a phase token", { err });
    return false;
  }
}

// ── Internal ────────────────────────────────────────────────────────

async function getInstallationToken(config: {
  appId: string;
  privateKeyPath: string;
  installationId: string;
  repositories?: string[];
  permissions?: GitHubTokenPermissions;
  baseUrl?: string;
}): Promise<{ token: string; expiresAt: string }> {
  const jwtToken = appJwt(config.appId, config.privateKeyPath);

  // Exchange for installation token
  const requestBody: Record<string, unknown> = {};
  if (config.repositories && config.repositories.length > 0) {
    requestBody.repositories = config.repositories;
  }
  if (config.permissions && Object.keys(config.permissions).length > 0) {
    requestBody.permissions = config.permissions;
  }
  const hasRequestBody = Object.keys(requestBody).length > 0;

  const res = await fetch(
    `${(config.baseUrl ?? "https://api.github.com").replace(/\/+$/, "")}/app/installations/${config.installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwtToken}`,
        Accept: "application/vnd.github+json",
        ...(hasRequestBody ? { "Content-Type": "application/json" } : {}),
      },
      body: hasRequestBody ? JSON.stringify(requestBody) : undefined,
    }
  );

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub App token request failed (${res.status}): ${body}`);
  }

  const data = await res.json();

  // Log the scope GitHub actually GRANTED the minted token (the executor already
  // logs the *requested* profile before this call). The mint response carries
  // `repository_selection` + `permissions` — the exact datapoint that
  // distinguishes "the injected token is correctly write-scoped, so a downstream
  // 403 is a transit/env narrowing" from "the mint itself came back read-only /
  // wrong-repo" (issue #215). For a repo-scoped mint `repositories` names the
  // covered repos; for a full-installation mint it's absent and selection="all".
  const grantedRepos = Array.isArray(data.repositories)
    ? data.repositories.map((r: { full_name?: string; name?: string }) => r.full_name ?? r.name).join(",")
    : "(all)";
  log.info("Mint granted", {
    repositorySelection: data.repository_selection ?? "?",
    permissions: data.permissions ?? "?",
    repositories: grantedRepos,
  });

  return { token: data.token, expiresAt: data.expires_at };
}

function execGit(args: string[]): void {
  execFileSync("git", args, { stdio: "pipe" });
}
