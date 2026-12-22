import crypto from "node:crypto";

/**
 * Signed URLs for the public media route
 * (`GET /admin/api/public/artifacts/:owner/:repo/:key/:doc`).
 *
 * The route answers without a login because GitHub's image proxy (and a
 * viewer's browser, for `<video>`) fetches what a PR or issue comment embeds.
 * So a URL is served with `?sig=` (or, with no `sig` at all, only for a
 * managed public repo — see artifact-visibility.ts): a base64url HMAC-SHA256 over the
 * decoded `owner/repo/key/doc`, keyed by a key derived from `ADMIN_SECRET`
 * under its own label. There is no expiry — an old comment must keep
 * rendering — so rotating `ADMIN_SECRET` is the way to revoke every URL.
 *
 * Agents never sign: a prompt hands the agent the unsigned base
 * (`{{artifactBaseUrl}}`), and the harness signs the URLs in a run's message
 * as it posts it ({@link signArtifactUrls}), only those under that run's own
 * base, so one run cannot obtain a URL for another run's files.
 */

export const PUBLIC_ARTIFACT_PATH = "/admin/api/public/artifacts";

const KEY_LABEL = "artifact-url:v1";

export interface ArtifactRef {
  owner: string;
  repo: string;
  key: string;
  doc: string;
}

/** The URL-signing key derived from the admin secret. */
export function artifactUrlKey(adminSecret: string): Buffer {
  return crypto.createHmac("sha256", adminSecret).update(KEY_LABEL).digest();
}

/** The signature for one artifact (over the decoded path segments). */
export function artifactSig(key: Buffer, ref: ArtifactRef): string {
  return crypto
    .createHmac("sha256", key)
    .update(`${ref.owner}/${ref.repo}/${ref.key}/${ref.doc}`)
    .digest("base64url");
}

/** Whether `sig` is the signature for `ref`, compared in constant time. */
export function verifyArtifactSig(key: Buffer, ref: ArtifactRef, sig: string | undefined): boolean {
  if (!sig) return false;
  const want = Buffer.from(artifactSig(key, ref));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Sign every artifact URL in `text` that sits directly under `artifactBaseUrl`
 * (`<publicUrl>/admin/api/public/artifacts/<owner>/<repo>/<key>`): each
 * `<base>/<doc>` gets `?sig=…` (an existing `sig` query is replaced). URLs under
 * any other base are left as written, so they stay unservable.
 */
export function signArtifactUrls(text: string, artifactBaseUrl: string | undefined, key: Buffer): string {
  if (!artifactBaseUrl || !text) return text;
  const base = artifactBaseUrl.replace(/\/+$/, "");
  const at = base.indexOf(PUBLIC_ARTIFACT_PATH + "/");
  if (at < 0) return text;
  const parts = base.slice(at + PUBLIC_ARTIFACT_PATH.length + 1).split("/");
  if (parts.length !== 3) return text;
  const decoded = parts.map(decode);
  if (decoded.some((p) => p === null)) return text;
  const [owner, repo, issueKey] = decoded as [string, string, string];
  // `<base>/<doc>` with an optional `?sig=<value>` already there. A doc is one
  // path segment: it stops at whitespace, a quote, a bracket or a query/fragment.
  const re = new RegExp(`${escapeRegExp(base)}/([^\\s/?#"'<>()\\[\\]\`]+)(\\?sig=[A-Za-z0-9_-]*)?`, "g");
  return text.replace(re, (match, docSegment: string) => {
    const doc = decode(docSegment);
    if (doc === null) return match;
    return `${base}/${docSegment}?sig=${artifactSig(key, { owner, repo, key: issueKey, doc })}`;
  });
}
