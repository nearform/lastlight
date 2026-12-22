import { slackWorkspaceAllowed, type TokenPayload } from "./auth.js";

/**
 * Re-check, at token refresh, that the person behind a session may still sign
 * in. Tokens are stateless, so this is where a removed user's session ends: a
 * refresh that fails here sends them back to the login screen, and their last
 * token dies within `TOKEN_TTL_SECONDS`.
 *
 * - **password** — nothing to ask: a password session's signing key is bound to
 *   the current `ADMIN_PASSWORD`, so a changed password already killed it.
 * - **github** — the App's own `GET /orgs/{org}/members/{username}` (installation
 *   token). The user's OAuth token is never stored, so the App's org view is the
 *   only credential that can re-ask; it needs the App's org **Members: read**
 *   permission (team visibility needs it too). With `GITHUB_ALLOWED_ORG=*`
 *   there is no membership to check.
 * - **slack** — `users.info` of the stored user id with the bot token: the user
 *   must exist, not be deleted, and belong to the team they signed in from.
 *   With no bot token configured the check cannot run, so the refresh is
 *   refused: a Slack session then lasts one token (12 hours) and the user
 *   signs in again, which re-checks the workspace at the OAuth callback.
 *
 * Fails closed: any error, missing client or missing identity refuses.
 */
export interface IdentityRecheckDeps {
  githubAllowedOrg?: string;
  /** Whether `login` is a member of `org`, asked with the App's credentials. Throws when it cannot tell. */
  isOrgMember?: (org: string, login: string) => Promise<boolean>;
  slackBotToken?: string;
  slackAllowedWorkspace?: string;
  fetch?: typeof fetch;
}

export type RecheckResult = { ok: true; checked: boolean } | { ok: false; reason: string };

export async function recheckIdentity(payload: TokenPayload, deps: IdentityRecheckDeps): Promise<RecheckResult> {
  switch (payload.method) {
    case "password":
      return { ok: true, checked: false };
    case "github":
      return recheckGithub(payload, deps);
    case "slack":
      return recheckSlack(payload, deps);
    default:
      return { ok: false, reason: "no_method" };
  }
}

async function recheckGithub(payload: TokenPayload, deps: IdentityRecheckDeps): Promise<RecheckResult> {
  const org = deps.githubAllowedOrg;
  if (!org) return { ok: false, reason: "github_not_configured" };
  if (org === "*") return { ok: true, checked: false };
  if (!payload.login) return { ok: false, reason: "no_login" };
  if (!deps.isOrgMember) return { ok: false, reason: "no_github_app" };
  try {
    return (await deps.isOrgMember(org, payload.login))
      ? { ok: true, checked: true }
      : { ok: false, reason: "not_org_member" };
  } catch {
    return { ok: false, reason: "membership_check_failed" };
  }
}

async function recheckSlack(payload: TokenPayload, deps: IdentityRecheckDeps): Promise<RecheckResult> {
  if (!slackWorkspaceAllowed(deps.slackAllowedWorkspace, payload.slackTeamId, payload.slackTeamDomain)) {
    return { ok: false, reason: "workspace_not_allowed" };
  }
  if (!deps.slackBotToken) return { ok: false, reason: "slack_recheck_unavailable" };
  if (!payload.slackUserId || !payload.slackTeamId) return { ok: false, reason: "no_slack_identity" };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`https://slack.com/api/users.info?user=${encodeURIComponent(payload.slackUserId)}`, {
      headers: { Authorization: `Bearer ${deps.slackBotToken}` },
    });
    if (!res.ok) return { ok: false, reason: "slack_check_failed" };
    const body = (await res.json()) as { ok?: boolean; user?: { deleted?: boolean; team_id?: string } };
    if (body.ok !== true || !body.user) return { ok: false, reason: "slack_user_not_found" };
    if (body.user.deleted) return { ok: false, reason: "slack_user_deleted" };
    if (body.user.team_id !== payload.slackTeamId) return { ok: false, reason: "slack_team_mismatch" };
    return { ok: true, checked: true };
  } catch {
    return { ok: false, reason: "slack_check_failed" };
  }
}
