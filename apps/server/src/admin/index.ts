import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import type { StateDb } from "../state/db.js";
import { SessionReader } from "./sessions.js";
import { ChatSessionReader } from "./chat-session-reader.js";
import { createAdminRoutes, binaryMimeForArtifact, fileRangeResponse, type AdminConfig } from "./routes.js";
import { InflightLimit } from "../connectors/webhook-ingress.js";
import { SessionLog } from "../session-log.js";
import { BuildAssetStore } from "../state/build-assets.js";
import { artifactUrlKey, verifyArtifactSig } from "./artifact-url.js";
import { createUnsignedArtifactGate } from "./artifact-visibility.js";
import { isManagedRepo } from "../managed-repos.js";

export { type AdminConfig } from "./routes.js";

/** Security headers added to every `/admin/*` response that lacks them. */
export const ADMIN_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // Scripts only from this origin: no inline script, no eval, no plugin
  // objects, no <base> retargeting. The dashboard build has no inline script
  // (its pre-paint theme script is `public/theme-init.js`). Only scripts are
  // restricted; styles and images keep the browser defaults.
  "Content-Security-Policy": "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "same-origin",
};

/**
 * Mount admin routes and dashboard static files onto the given Hono app.
 * This mounts directly so paths like /admin/assets/* resolve correctly.
 */
/**
 * Largest media file the public artifact route serves (a screenshot, a demo
 * video). A larger one is answered 404 from its size, never read.
 */
export const PUBLIC_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Public media responses streaming at once; more are answered 503. Each holds
 * one open file and streams from it (nothing is buffered whole), so this only
 * bounds file handles: it is set well above what a handful of slow readers can
 * occupy, and {@link PUBLIC_ARTIFACT_STREAM_DEADLINE_MS} frees a stalled one.
 */
export const PUBLIC_ARTIFACT_MAX_CONCURRENT = 256;
/** Longest one public media response may stream before it is destroyed and its slot freed. */
export const PUBLIC_ARTIFACT_STREAM_DEADLINE_MS = 60_000;

export function mountAdmin(app: Hono, db: StateDb, config: AdminConfig): void {
  const sessionLog = new SessionLog(config.sessionsDir);
  // Listed from the `executions` ledger, read from disk via each row's
  // `transcript_path` — see SessionReader.
  const sessions = new SessionReader(sessionLog, db.executions);
  // Chat is DB-backed: list comes from `executions` grouped by trigger_id
  // (the Slack thread), and message reads target the single jsonl owned by
  // that thread's agent_session_id rather than scanning every file in -app.
  const chatSessions = new ChatSessionReader(db, sessionLog);
  const apiRoutes = createAdminRoutes(db, sessions, chatSessions, config);

  // Baseline response headers for everything under /admin (dashboard HTML,
  // static assets, API). Registered first so it wraps every handler below; a
  // header a handler already set (the artifact routes' sandbox CSP) is kept.
  app.use("/admin/*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(ADMIN_SECURITY_HEADERS)) {
      if (!c.res.headers.has(name)) c.res.headers.set(name, value);
    }
  });

  // PUBLIC, unauthenticated, MEDIA-ONLY artifact route — registered on the
  // PARENT app BEFORE the `/admin/api` sub-app so it never enters that sub-app's
  // `authMiddleware`. Browser-QA screenshots AND `/demo` videos embedded in a
  // GitHub comment must be fetchable with no login: GitHub's image proxy fetches
  // <img> screenshots, and a viewer's browser streams <video> (sending `Range`
  // requests — hence rangeResponse). Non-media docs 404, so text handoff docs
  // (architect-plan.md, status.md, …) are NEVER exposed here — they stay behind
  // auth at `/admin/api/artifacts/*`. `BuildAssetStore`'s per-segment validation
  // blocks path traversal on every param.
  // A URL needs `?sig=`, an HMAC over owner/repo/key/doc the harness adds when
  // it posts a run's message (artifact-url.ts). The one exception: a URL with
  // NO signature (an embed posted before signing existed) is served when the
  // repo is managed, PUBLIC on GitHub and still the repository id recorded
  // with its artifacts (artifact-visibility.ts) — anything
  // else, or a lookup that fails, needs the signature. A wrong signature is a
  // 404 everywhere. Every refusal is a plain 404, so the route says nothing
  // about what exists.
  const publicArtifactStore = config.buildAssetsDir
    ? new BuildAssetStore(config.buildAssetsDir)
    : null;
  const urlKey = config.adminSecret ? artifactUrlKey(config.adminSecret) : null;
  const github = config.github;
  const mayServeUnsigned = createUnsignedArtifactGate({
    lookup: github ? (owner, repo) => github.getRepoIdentity(owner, repo) : null,
    isManaged: isManagedRepo,
    recordedRepoId: (owner, repo) => publicArtifactStore?.repoIdOf(owner, repo),
  });
  // Each public read holds a file open while its body streams: only so many at
  // once (a file-handle bound, not a throughput one), each for at most a minute.
  const publicReads = new InflightLimit(config.publicArtifactMaxConcurrent ?? PUBLIC_ARTIFACT_MAX_CONCURRENT);
  app.get("/admin/api/public/artifacts/:owner/:repo/:key/:doc", async (c) => {
    const { owner, repo, key, doc } = c.req.param();
    if (!publicArtifactStore || !urlKey) return c.json({ error: "not found" }, 404);
    const mime = binaryMimeForArtifact(doc);
    if (!mime) return c.json({ error: `not found: ${doc}` }, 404); // media-only gate
    const sig = c.req.query("sig");
    // Unsigned: only a GitHub issue/PR key (`issue-N`). A Jira ticket's or a
    // run-scoped key's media is stored under the repo too, but the repo being
    // public says nothing about that ticket or run.
    const allowed =
      sig === undefined
        ? /^issue-\d+$/.test(key) && (await mayServeUnsigned(owner, repo))
        : verifyArtifactSig(urlKey, { owner, repo, key, doc }, sig);
    if (!allowed) return c.json({ error: "not found" }, 404);
    const release = publicReads.tryAcquire();
    if (!release) return c.json({ error: "busy" }, 503, { "Retry-After": "5" });
    try {
      // Streamed from the file, only the bytes asked for; a file over the
      // public cap is answered as missing.
      const file = publicArtifactStore.openForRead({ owner, repo, issueKey: key }, doc, PUBLIC_ARTIFACT_MAX_BYTES);
      if (file === undefined) {
        release();
        return c.json({ error: `not found: ${doc}` }, 404);
      }
      return fileRangeResponse(c.req.header("range"), file, mime, "public, max-age=300", doc, release, {
        headOnly: c.req.raw.method === "HEAD",
        maxStreamMs: PUBLIC_ARTIFACT_STREAM_DEADLINE_MS,
      });
    } catch (err: unknown) {
      release();
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // API at /admin/api/*
  app.route("/admin/api", apiRoutes);

  // Static dashboard assets at /admin/*
  app.use("/admin/*", serveStatic({ root: "dashboard/dist", rewriteRequestPath: (p) => p.replace(/^\/admin/, "") }));

  // SPA fallback — serve index.html for any /admin/* that didn't match above
  app.get("/admin/*", serveStatic({ root: "dashboard/dist", path: "index.html" }));
  app.get("/admin", serveStatic({ root: "dashboard/dist", path: "index.html" }));
}
