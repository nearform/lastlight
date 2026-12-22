import { createToken, tokenKeys, type LoginMethod } from "#src/admin/auth.js";

/**
 * A token the admin routes built from a test config accept: signed with
 * `secret` (and, for a password session, the config's `adminPassword`) against
 * the in-memory session epoch `createAdminRoutes` starts from. The route's
 * config must still enable `method`, or the token is refused like any other.
 */
export function testToken(
  secret: string,
  method?: LoginMethod,
  login?: string,
  opts: { adminPassword?: string } = {},
): string {
  const keys = tokenKeys({
    secret,
    adminPassword: method === "password" ? (opts.adminPassword ?? "hunter2") : undefined,
  });
  return createToken(keys, method, login);
}

/** The GitHub OAuth settings that enable `github` sessions in a test config. */
export const GITHUB_OAUTH_TEST_CONFIG = {
  githubOAuthClientId: "gh-client",
  githubOAuthClientSecret: "gh-secret",
  githubAllowedOrg: "*",
} as const;
