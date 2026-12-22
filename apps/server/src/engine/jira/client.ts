// JiraClient — the harness-side Jira Cloud REST v3 client (issue #501). Basic
// auth as the bot account, with a bounded wait on 429. Used only by the harness
// (connector, notifier, lifecycle, the webhook CLI); agents never see it.
//
// Base URL: a SCOPED token authenticates against the gateway
// (api.atlassian.com/ex/jira/{cloudId}); a classic token uses the site URL.
// `cloudId` (config) picks the path — see JiraConfig.

import { logger } from "../../logging/logger.js";
import type { JiraConfig } from "../../config/config.js";
import { hasMention, restrictMentions, type AdfDoc } from "./adf.js";

const log = logger("jira");

/**
 * How long one call waits out 429s before giving up, by DEFAULT. Deliberately
 * SMALL: most callers are on a run's path, where the notifier transports are
 * serialized, so a long backoff would freeze checklist updates behind a single
 * rate-limited request (#517 review). The `webhook sync` CLI — not on a run's
 * path, and happier to wait than to fail — passes a larger `maxRetryWaitMs`.
 */
const DEFAULT_MAX_RETRY_WAIT_MS = 10_000;

/**
 * Per-request timeout. A hung Jira must never STALL a run (spec decision 8: a
 * Jira outage never fails *or stalls* a run), so every attempt carries an
 * `AbortSignal.timeout` — without it a `fetch` that never resolves hangs the
 * awaiting call forever. Injectable via `JiraClientDeps.requestTimeoutMs`.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Exponential-backoff base and per-step cap for a 429 wait. The wait is
 * `max(Retry-After, base * 2^(attempt-1))`, capped per step — so a genuine
 * Retry-After is honoured, but a server that keeps answering 429 with a zero or
 * past hint is retried a handful of times (1s, 2s, 4s…) within the total bound,
 * not ~300 times at one request per second. The growing base also guarantees
 * `waited` advances, so the bound always trips.
 */
const RETRY_BACKOFF_BASE_MS = 1_000;
const RETRY_BACKOFF_STEP_CAP_MS = 60_000;

/** A Jira request that kept getting 429'd past the wait bound. */
export class JiraRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraRateLimitError";
  }
}

/** A Jira request that didn't respond within the per-request timeout. */
export class JiraTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraTimeoutError";
  }
}

/** A non-2xx Jira response. `status` and `body` are carried for the caller's log. */
export class JiraApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "JiraApiError";
  }
}

/**
 * A 401: Jira rejected the credentials. Jira answers an expired, revoked or
 * wrong token (or a wrong email) the same way, so this can't say which (§11).
 */
export class JiraAuthError extends JiraApiError {
  constructor(message: string, body: string) {
    super(message, 401, body);
    this.name = "JiraAuthError";
  }
}

export interface JiraMyself {
  accountId: string;
  displayName?: string;
  accountType?: string;
}

export interface JiraComment {
  id: string;
  /** The thread's first comment, when this is a reply (Jira threads are one level deep). */
  parentId?: string;
  authorAccountId?: string;
  authorName?: string;
  body: AdfDoc;
  created?: string;
}

export interface JiraIssue {
  key: string;
  summary: string;
  description: AdfDoc | null;
  labels: string[];
  components: string[];
  status: string | null;
  /** The ticket's issue type (Bug, Story, Task…) and priority, by name (#501 phase 4: triage reads them). */
  issueType: string | null;
  priority: string | null;
}

export interface JiraTransition {
  id: string;
  name: string;
  toStatus: string | null;
}

/**
 * An admin webhook as `/rest/webhooks/1.0/webhook` returns it (shape verified
 * on Cloud; the list also carries description / lastUpdated*, unused here).
 * The create response has `self` but no `id`.
 */
export interface JiraWebhook {
  name: string;
  url: string;
  events: string[];
  self?: string;
  /** Numeric id — present on list items. */
  id?: number;
  /** False when disabled in the Jira UI. A PUT without it keeps the current state. */
  enabled?: boolean;
  /** Whether a secret is set (deliveries HMAC-signed). The secret itself is never returned. */
  isSigned?: boolean;
  /** The UI's "Exclude body" checkbox — true means deliveries carry no payload. */
  excludeBody?: boolean;
  filters?: Record<string, string>;
}

/** The desired admin-webhook state the reconcile CLI creates/updates. */
export interface JiraWebhookSpec {
  name: string;
  url: string;
  events: string[];
  jql?: string;
  secret?: string;
}

export interface JiraClientDeps {
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetryWaitMs?: number;
  /** Per-request timeout in ms (default 15s) — a hung request aborts rather than stalling the run. */
  requestTimeoutMs?: number;
  /** Called on every 401, before the `JiraAuthError` is thrown (the server counts them; §11). */
  onAuthError?: () => void;
}

export type JiraCreds = Pick<JiraConfig, "siteUrl" | "cloudId" | "email" | "apiToken">;

export class JiraClient {
  private readonly onAuthError?: () => void;
  private readonly base: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxWaitMs: number;
  private readonly requestTimeoutMs: number;

  constructor(creds: JiraCreds, deps: JiraClientDeps = {}) {
    this.base = creds.cloudId
      ? `https://api.atlassian.com/ex/jira/${creds.cloudId}`
      : creds.siteUrl.replace(/\/+$/, "");
    this.authHeader = "Basic " + Buffer.from(`${creds.email}:${creds.apiToken}`).toString("base64");
    this.fetchImpl = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxWaitMs = deps.maxRetryWaitMs ?? DEFAULT_MAX_RETRY_WAIT_MS;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onAuthError = deps.onAuthError;
  }

  // --- REST v3 ---------------------------------------------------------------

  async myself(): Promise<JiraMyself> {
    return this.json<JiraMyself>("GET", "/rest/api/3/myself");
  }

  private selfId: Promise<string | undefined> | null = null;

  /**
   * This client's own account id, looked up once; undefined when the lookup
   * fails, which is asked again next time.
   */
  selfAccountId(): Promise<string | undefined> {
    return (this.selfId ??= this.myself()
      .then((me) => me.accountId || undefined)
      .catch((err: unknown) => {
        log.warn("Couldn't look up the Jira account's own id", { err });
        this.selfId = null;
        return undefined;
      }));
  }

  /** `body` with mentions of anyone but this account made plain text (#639); no lookup without a mention. */
  private async ownMentionsOnly(body: AdfDoc): Promise<AdfDoc> {
    if (!hasMention(body)) return body;
    const self = await this.selfAccountId();
    return restrictMentions(body, new Set(self ? [self] : []));
  }

  async getIssue(key: string): Promise<JiraIssue> {
    const raw = await this.json<RawIssue>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,labels,components,status,issuetype,priority`,
    );
    const f = raw.fields ?? {};
    return {
      key: raw.key,
      summary: f.summary ?? "",
      description: f.description ?? null,
      labels: f.labels ?? [],
      components: (f.components ?? []).map((c) => c.name).filter((n): n is string => !!n),
      status: f.status?.name ?? null,
      issueType: f.issuetype?.name ?? null,
      priority: f.priority?.name ?? null,
    };
  }

  /**
   * The ticket's latest `limit` comments, oldest first. Read newest-first from
   * the comments endpoint and reversed, so a long ticket yields its latest
   * comments rather than the first page of its oldest.
   */
  async getRecentComments(key: string, limit: number): Promise<JiraComment[]> {
    const raw = await this.json<{ comments?: RawComment[] }>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${limit}`,
    );
    return (raw.comments ?? [])
      .map((c) => ({
        id: c.id,
        ...(c.parentId !== undefined ? { parentId: String(c.parentId) } : {}),
        authorAccountId: c.author?.accountId,
        authorName: c.author?.displayName,
        body: c.body,
        created: c.created,
      }))
      .reverse();
  }

  /** One comment, with its thread (`parentId`) when it is a reply. */
  async getComment(key: string, commentId: string): Promise<JiraComment> {
    const c = await this.json<RawComment>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(commentId)}`,
    );
    return {
      id: c.id,
      ...(c.parentId !== undefined ? { parentId: String(c.parentId) } : {}),
      authorAccountId: c.author?.accountId,
      authorName: c.author?.displayName,
      body: c.body,
      created: c.created,
    };
  }

  /**
   * Create a comment; returns its id. With `parentId` (a thread's root comment)
   * it is a reply in that thread. Jira's API doesn't document `parentId` on
   * create (it reads back on every threaded comment, and a create with it was
   * verified on a live site), so if Jira ever answers it with a 400 the comment
   * is posted top-level instead, rather than lost.
   */
  async addComment(key: string, adf: AdfDoc, opts: { parentId?: string } = {}): Promise<string> {
    const body = await this.ownMentionsOnly(adf);
    const path = `/rest/api/3/issue/${encodeURIComponent(key)}/comment`;
    if (opts.parentId) {
      try {
        return (await this.json<{ id: string }>("POST", path, { body, parentId: Number(opts.parentId) })).id;
      } catch (err) {
        if (!(err instanceof JiraApiError && err.status === 400)) throw err;
        log.warn("Jira refused a threaded reply; posting it top-level", { key, parentId: opts.parentId, err });
      }
    }
    return (await this.json<{ id: string }>("POST", path, { body })).id;
  }

  /**
   * Edit a comment. Jira emails watchers about an edit, unlike GitHub, so a
   * caller that edits often (a run's checklist) passes `notifyUsers: false`,
   * which keeps the edit out of watchers' emails (verified on the test board,
   * December 2026). If Jira refuses that for this account (a 400 or 403), the
   * edit is made normally instead: noisier, but nothing is lost.
   */
  async updateComment(key: string, commentId: string, adf: AdfDoc, opts: { notifyUsers?: boolean } = {}): Promise<void> {
    const body = await this.ownMentionsOnly(adf);
    const path = `/rest/api/3/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(commentId)}`;
    if (opts.notifyUsers === false) {
      try {
        await this.json<void>("PUT", `${path}?notifyUsers=false`, { body });
        return;
      } catch (err) {
        if (!(err instanceof JiraApiError && (err.status === 400 || err.status === 403))) throw err;
        log.warn("Jira refused a silent comment edit; editing it normally", { key, commentId, err });
      }
    }
    await this.json<void>("PUT", path, { body });
  }

  async deleteComment(key: string, commentId: string): Promise<void> {
    await this.json<void>(
      "DELETE",
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(commentId)}`,
    );
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const res = await this.json<{ transitions?: RawTransition[] }>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`,
    );
    return (res.transitions ?? []).map((t) => ({ id: t.id, name: t.name, toStatus: t.to?.name ?? null }));
  }

  async transition(key: string, transitionId: string): Promise<void> {
    await this.json<void>("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      transition: { id: transitionId },
    });
  }

  /** Upsert a remote link — a repeat with the same `globalId` replaces, never duplicates. */
  async addRemoteLink(key: string, link: { globalId: string; url: string; title: string }): Promise<void> {
    await this.json<void>("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`, {
      globalId: link.globalId,
      object: { url: link.url, title: link.title },
    });
  }

  async addLabels(key: string, labels: string[]): Promise<void> {
    await this.editLabels(key, { add: labels });
  }

  /** Add and remove labels in one edit; both are no-ops for a label already there / not there, so a repeat is safe. */
  async editLabels(key: string, labels: { add?: readonly string[]; remove?: readonly string[] }): Promise<void> {
    const ops = [...(labels.add ?? []).map((add) => ({ add })), ...(labels.remove ?? []).map((remove) => ({ remove }))];
    if (ops.length === 0) return;
    await this.json<void>("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: ops } });
  }

  // --- Admin webhooks (`/rest/webhooks/1.0/`) --------------------------------

  async listWebhooks(): Promise<JiraWebhook[]> {
    const list: unknown = await this.json<unknown>("GET", "/rest/webhooks/1.0/webhook");
    if (!Array.isArray(list)) {
      throw new Error(`Jira's webhook list wasn't a list (got ${list === null ? "null" : typeof list})`);
    }
    // An entry with no url can't be ours; keep it (as "") rather than crash on it.
    return list.map((w: JiraWebhook) => (typeof w?.url === "string" ? w : { ...w, url: "" }));
  }

  async createWebhook(spec: JiraWebhookSpec): Promise<{ self?: string }> {
    return this.json<{ self?: string }>("POST", "/rest/webhooks/1.0/webhook", webhookBody(spec));
  }

  async updateWebhook(id: string, spec: JiraWebhookSpec): Promise<void> {
    await this.json<void>("PUT", `/rest/webhooks/1.0/webhook/${encodeURIComponent(id)}`, webhookBody(spec));
  }

  async deleteWebhook(id: string): Promise<void> {
    await this.json<void>("DELETE", `/rest/webhooks/1.0/webhook/${encodeURIComponent(id)}`);
  }

  // --- transport -------------------------------------------------------------

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 401) {
        this.onAuthError?.();
        throw new JiraAuthError(`Jira ${method} ${path} failed: 401 (credentials rejected)`, text);
      }
      throw new JiraApiError(`Jira ${method} ${path} failed: ${res.status}`, res.status, text);
    }
    if (res.status === 204) return undefined as T;
    // The per-request timeout also covers streaming the body, so a hang HERE
    // aborts too — type it like the fetch so a caller branching on
    // JiraTimeoutError still catches it (#517 review).
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      if (isAbortTimeout(err)) {
        throw new JiraTimeoutError(
          `Jira ${method} ${path} timed out reading the response after ${Math.round(this.requestTimeoutMs / 1000)}s`,
        );
      }
      throw err;
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const url = this.base + path;
    const init: RequestInit = {
      method,
      headers: {
        Authorization: this.authHeader,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };

    // Exponential backoff on 429, bounded by total wait — see the backoff note.
    // Each attempt carries its OWN timeout signal so a retry isn't bounded by a
    // consumed one, and a hung request aborts instead of stalling the run.
    let waited = 0;
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.requestTimeoutMs) });
      } catch (err) {
        if (isAbortTimeout(err)) {
          throw new JiraTimeoutError(
            `Jira ${method} ${path} timed out after ${Math.round(this.requestTimeoutMs / 1000)}s`,
          );
        }
        throw err;
      }
      if (res.status !== 429) return res;
      attempt += 1;
      const backoff = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (attempt - 1), RETRY_BACKOFF_STEP_CAP_MS);
      const wait = Math.max(retryAfterMs(res.headers.get("retry-after")), backoff);
      if (waited + wait > this.maxWaitMs) {
        throw new JiraRateLimitError(
          `Jira rate limited; next wait ${Math.round(wait / 1000)}s would exceed the ` +
            `${Math.round(this.maxWaitMs / 1000)}s bound (attempt ${attempt})`,
        );
      }
      log.warn("rate limited; backing off", { url, waitMs: wait, waited, attempt });
      await this.sleep(wait);
      waited += wait;
    }
  }
}

/**
 * The server's `Retry-After` in ms, or 0 when it gives no usable guidance (a
 * zero, a past HTTP date, or an unparseable value). The caller takes the max of
 * this and its exponential backoff, so 0 means "no hint — use backoff". Absent
 * stays a minute: the server said nothing, so don't retry eagerly. Note this
 * 60s floor exceeds the small run-path wait bound (10s default), so a 429 with
 * no `Retry-After` fails on the first attempt on a run's path — acceptable
 * because Jira is best-effort there; the `webhook sync` CLI's larger bound
 * absorbs it (#517 review).
 */
function retryAfterMs(header: string | null, now: number = Date.now()): number {
  if (!header) return 60_000;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? 60_000 : Math.max(0, at - now);
}

/**
 * True when an error is an `AbortSignal.timeout` abort (the request didn't
 * respond in time). `AbortSignal.timeout` aborts with a `TimeoutError`
 * DOMException; a caller-triggered abort would be `AbortError`. Both mean "the
 * request did not complete", which is what the per-request timeout guards.
 */
function isAbortTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/**
 * The `filters` key an admin webhook's JQL is written under and read back from
 * (verified on Cloud: the list returns it verbatim). One constant, so the body
 * `sync` writes and the field reconcile compares can't drift apart.
 */
export const WEBHOOK_JQL_FILTER_KEY = "issue-related-events-section";

function webhookBody(spec: JiraWebhookSpec): Record<string, unknown> {
  return {
    name: spec.name,
    url: spec.url,
    events: spec.events,
    excludeBody: false,
    ...(spec.jql ? { filters: { [WEBHOOK_JQL_FILTER_KEY]: spec.jql } } : {}),
    ...(spec.secret ? { secret: spec.secret } : {}),
  };
}

interface RawIssue {
  key: string;
  fields?: {
    summary?: string;
    description?: AdfDoc | null;
    labels?: string[];
    components?: Array<{ name?: string }>;
    status?: { name?: string };
    issuetype?: { name?: string };
    priority?: { name?: string };
  };
}

interface RawComment {
  id: string;
  parentId?: string | number;
  author?: { accountId?: string; displayName?: string };
  body: AdfDoc;
  created?: string;
}

interface RawTransition {
  id: string;
  name: string;
  to?: { name?: string };
}
