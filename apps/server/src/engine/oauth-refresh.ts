/**
 * The harness side of an OAuth token refresh: `resolveOAuthApiKey` from the
 * shared layer, with every token value registered for redaction around it.
 *
 * `lastlight-shared` cannot reach core's secret registry (it is pino-free and
 * the CLI depends on it), so the registration happens here. The stored pair is
 * registered BEFORE the refresh, because a failed refresh can carry the
 * provider's reply (which may echo either token) in its error message; the new
 * pair is registered as soon as it exists.
 */
import { loadAuthMap, resolveOAuthApiKey, type OAuthKeyResult } from "./oauth.js";
import { registerSecret } from "../security/secret-redaction.js";

function registerTokenFields(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const rec = value as Record<string, unknown>;
  for (const key of ["access", "refresh"]) {
    if (typeof rec[key] === "string") registerSecret(rec[key] as string);
  }
}

/** {@link resolveOAuthApiKey} with the stored and refreshed tokens registered for redaction. */
export async function resolveOAuthApiKeyRedacted(
  id: string,
  file?: string,
  stateDir?: string,
): Promise<OAuthKeyResult | null> {
  registerTokenFields(loadAuthMap(file, stateDir)[id]);
  const res = await resolveOAuthApiKey(id, file, stateDir);
  if (res) {
    registerSecret(res.apiKey);
    registerTokenFields(res.credentials);
  }
  return res;
}

/**
 * What may be said about a failed refresh: the error's name and, when it has
 * one, its HTTP status. Never the message, which can hold the provider's JSON
 * reply.
 */
export function describeOAuthRefreshError(err: unknown): { errName: string; status?: number } {
  const errName = err instanceof Error ? err.name : typeof err;
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const status = [rec.status, rec.statusCode].find((v) => typeof v === "number" && Number.isInteger(v)) as
    | number
    | undefined;
  return status === undefined ? { errName } : { errName, status };
}
