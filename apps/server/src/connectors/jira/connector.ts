import { EventEmitter } from "events";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import type { Hono } from "hono";
import type { Connector, EventEnvelope } from "../types.js";
import type { JiraConfig } from "../../config/config.js";
import { JiraApiError, JiraRateLimitError, type JiraClient } from "../../engine/jira/client.js";
import { markdownToAdf } from "../../engine/jira/adf.js";
import { logger } from "../../logging/logger.js";
import { ReplayCache, SMALL_WEBHOOK_MAX_BODY_BYTES, webhookBodyLimit, webhookMaxBodyBytes } from "../webhook-ingress.js";
import { buildJiraEnvelopeFields, screenJiraDelivery } from "./normalize.js";
import { JIRA_CONTEXT_COMMENTS } from "../../engine/jira/ticket-context.js";
import type { JiraHealth } from "../../engine/jira/health.js";

const log = logger("jira");

/** How many delivery keys to remember for dedup, and for how long. */
const SEEN_LIMIT = 10_000;
const SEEN_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * The waits before each retry of a ticket read that failed transiently — three
 * attempts over ~7s, enough for a brief Jira blip. Jira already has its 200, so
 * it won't redeliver: without these, one 5xx would lose the mention.
 */
const TICKET_READ_RETRY_DELAYS_MS = [2_000, 5_000];

export interface JiraConnectorConfig {
  jira: JiraConfig;
  /** The runtime client (the bot account) — reads tickets, posts replies. */
  client: JiraClient;
  botName: string;
  /** Shared Hono app to mount `POST /webhooks/jira` on. */
  honoApp: Hono;
  /** Counts rejected signatures for the dashboard and a rate-limited warning (§11). */
  health?: JiraHealth;
  /** Test seam: the waits between ticket-read attempts (default {@link TICKET_READ_RETRY_DELAYS_MS}). */
  retryDelaysMs?: readonly number[];
  /**
   * Whether a run on this trigger id (`jira:{site}:{KEY}`) is waiting at a
   * reply gate. A comment that doesn't mention the bot is read only when one
   * is (it may be the answer); otherwise it is dropped before the ticket is
   * read, as every unmentioned comment was before. Unset: always dropped.
   */
  hasPendingReplyGate?: (triggerId: string) => Promise<boolean>;
}

/**
 * Jira Cloud admin-webhook connector (issue #501). Mounts `POST /webhooks/jira`:
 * verifies the HMAC over the raw bytes, acks at once, then — off the request —
 * dedups, screens (own account, allowlist, mapped project, trigger), reads the
 * ticket and emits a `ticket.*` envelope whose `reply` posts a Jira comment.
 */
export class JiraWebhookConnector extends EventEmitter implements Connector {
  readonly name = "jira";
  private readonly cfg: JiraConnectorConfig;
  private botAccountId: string | null = null;
  private seen = new ReplayCache(SEEN_TTL_MS, SEEN_LIMIT);

  constructor(cfg: JiraConnectorConfig) {
    super();
    this.cfg = cfg;
    this.mountRoute(cfg.honoApp);
  }

  async start(): Promise<void> {
    await this.resolveBotAccountId();
    log.info("Listening for Jira webhooks at /webhooks/jira");
  }

  async stop(): Promise<void> {
    // Shares the main HTTP server; nothing to stop.
  }

  private mountRoute(app: Hono): void {
    // Jira payloads are small: refuse a large body before it is buffered or hashed.
    const limit = webhookBodyLimit(webhookMaxBodyBytes(SMALL_WEBHOOK_MAX_BODY_BYTES));
    app.post("/webhooks/jira", limit, async (c) => {
      const raw = Buffer.from(await c.req.arrayBuffer());
      // Either way in (#501 phase 6): the admin webhook signs the body; a Jira
      // Automation rule can't, so it sends the secret itself in a header.
      const secret = this.cfg.jira.webhookSecret;
      const via: JiraDeliveryAuth | undefined = verifyJiraSignature(raw, c.req.header("x-hub-signature") ?? "", secret)
        ? "signature"
        : verifyJiraSecretHeader(c.req.header("x-lastlight-secret") ?? "", secret)
          ? "secret-header"
          : undefined;
      if (!via) {
        this.cfg.health?.signatureRejected();
        return c.json({ error: "Invalid signature" }, 401);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return c.json({ error: "Invalid JSON" }, 400);
      }
      // The header id is unsigned, so it only labels the delivery in logs; the
      // dedup key is built from fields inside the signed body, so a replayed
      // body is a repeat whatever header it carries.
      const dedupKey = signedDedupKey(payload, raw);
      const deliveryId = c.req.header("x-atlassian-webhook-identifier") ?? dedupKey;
      if (this.markSeen(dedupKey)) {
        log.info("Dropped a repeated Jira delivery", { deliveryId, via });
        return c.body(null, 200);
      }
      // Ack now, work after: reading the ticket must not hold Jira's request.
      setImmediate(() => {
        this.handle(payload, deliveryId, dedupKey, via).catch((err) => log.error("Jira event handler error", { err }));
      });
      return c.body(null, 200);
    });
  }

  private async handle(payload: unknown, deliveryId: string, dedupKey: string, via: JiraDeliveryAuth): Promise<void> {
    const { jira, client, botName } = this.cfg;
    const botAccountId = await this.resolveBotAccountId();
    // Without our own id we can't drop our own events, so drop everything.
    if (!botAccountId) {
      log.warn("Dropping Jira event: the bot's accountId is unknown", { deliveryId });
      // Not consumed: a redelivery of it is handled once the id resolves.
      this.forget(dedupKey);
      return;
    }
    const screened = screenJiraDelivery(payload, {
      botAccountId,
      botName,
      allowedAccountIds: jira.allowedAccountIds,
      projects: jira.projects,
      triggerLabel: jira.triggerLabel,
    });
    if (!screened.ok) {
      log.info("Dropped Jira event", { deliveryId, via, reason: screened.reason });
      return;
    }
    log.debug("Jira event accepted", { deliveryId, via, key: screened.candidate.key, type: screened.candidate.type });
    const { candidate } = screened;
    if (candidate.mentioned === false) {
      // Only an answer to a waiting question gets further (the router checks
      // the thread); anything else said on the ticket costs nothing.
      const triggerId = `jira:${new URL(jira.siteUrl).host}:${candidate.key}`;
      const waiting = this.cfg.hasPendingReplyGate
        ? await this.cfg.hasPendingReplyGate(triggerId).catch((err: unknown) => {
            log.warn("Couldn't look up a pending reply gate", { deliveryId, key: candidate.key, err });
            return false;
          })
        : false;
      if (!waiting) {
        log.info("Dropped Jira event", { deliveryId, reason: "comment doesn't mention the bot" });
        return;
      }
    }
    const delays = this.cfg.retryDelaysMs ?? TICKET_READ_RETRY_DELAYS_MS;
    let issue;
    let recentComments;
    for (let attempt = 1; ; attempt++) {
      try {
        // One more than a run sees, since the triggering comment is left out.
        [issue, recentComments] = await Promise.all([
          client.getIssue(candidate.key),
          client.getRecentComments(candidate.key, JIRA_CONTEXT_COMMENTS + 1),
        ]);
        break;
      } catch (err) {
        const wait = delays[attempt - 1];
        if (wait === undefined || !isTransient(err)) {
          log.warn("Dropped Jira event: couldn't read the ticket", { deliveryId, key: candidate.key, attempt, err });
          // Not consumed: a redelivery of it is handled, not taken for a duplicate.
          this.forget(dedupKey);
          return;
        }
        log.info("Couldn't read the Jira ticket; retrying", { deliveryId, key: candidate.key, attempt, waitMs: wait, err });
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    // The triggering comment's thread comes from its `parentId`, which the
    // webhook doesn't carry. It's normally among the latest comments just
    // read; on a busy ticket it may not be, so read it on its own rather than
    // take a reply for a top-level comment (and miss the thread it answers).
    if (candidate.commentId && !recentComments.some((c) => c.id === candidate.commentId)) {
      try {
        recentComments = [...recentComments, await client.getComment(candidate.key, candidate.commentId)];
      } catch (err) {
        log.warn("Couldn't read the triggering comment; taking it as top-level", { deliveryId, key: candidate.key, err });
      }
    }
    const fields = buildJiraEnvelopeFields(candidate, issue, recentComments, {
      siteUrl: jira.siteUrl,
      projects: jira.projects,
      triggerLabel: jira.triggerLabel,
      botAccountId,
    });
    if (!fields) {
      log.info("Dropped Jira event", { deliveryId, reason: "created without the trigger label" });
      return;
    }
    const key = candidate.key;
    const parentId = fields.jira.threadRootId;
    const envelope: EventEnvelope = {
      id: `jira-${deliveryId}`,
      source: this.name,
      ...fields,
      senderIsBot: false,
      // The sender already passed the allowlist.
      authorAssociation: "MEMBER",
      raw: payload,
      // Best effort (decision 8): a failed Jira post is logged, never thrown.
      reply: async (msg: string) => {
        try {
          await client.addComment(key, markdownToAdf(msg), { parentId });
        } catch (err) {
          log.warn("Failed to post a Jira comment", { key, err });
        }
      },
      timestamp: new Date(),
    };
    this.emit("event", envelope);
  }

  /** `myself()` once, retried on the next event if it failed. */
  private async resolveBotAccountId(): Promise<string | null> {
    if (this.botAccountId) return this.botAccountId;
    try {
      this.botAccountId = (await this.cfg.client.myself()).accountId || null;
      if (this.botAccountId) log.info("Resolved Jira bot accountId");
    } catch (err) {
      log.warn("Could not resolve the Jira bot accountId — Jira events are dropped until it resolves", { err });
    }
    return this.botAccountId;
  }

  /** Undo {@link markSeen} for a delivery that wasn't handled. */
  private forget(key: string): void {
    this.seen.forget(key);
  }

  /** Record a delivery key; true if it was seen in the last 24 h (a redelivery). */
  private markSeen(key: string): boolean {
    return this.seen.checkAndMark(key);
  }
}

/**
 * Whether a failed Jira read may succeed if tried again: a timeout, a network
 * error or a 5xx. A 4xx won't (401 token, 403 permission, 404 deleted ticket),
 * and a rate-limit error means the client has already waited as long as it may.
 */
function isTransient(err: unknown): boolean {
  if (err instanceof JiraApiError) return err.status >= 500;
  return !(err instanceof JiraRateLimitError);
}

/** How a delivery proved it came from Jira: the admin webhook's signature, or an Automation rule's secret header. */
export type JiraDeliveryAuth = "signature" | "secret-header";

/**
 * Verify `X-Lastlight-Secret`, which a Jira Automation rule sends in place of a
 * signature (#501 phase 6): the webhook secret itself. Both sides are hashed
 * before the constant-time compare, so the timing gives away neither the
 * secret's length nor a matching prefix.
 */
export function verifyJiraSecretHeader(header: string, secret: string): boolean {
  if (!header || !secret) return false;
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(header), digest(secret));
}

/**
 * Verify `X-Hub-Signature: sha256=<hex>` — HMAC-SHA256 of the raw body bytes
 * (verified live: a re-serialised body won't match). Constant-time compare.
 */
export function verifyJiraSignature(raw: Buffer, header: string, secret: string): boolean {
  if (!header || !secret) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The dedup key for a delivery, built only from fields inside the signed body:
 * the event, its timestamp, the issue and comment ids, the comment's (else the
 * issue's) `updated` time and the changelog id. Jira's redelivery of an event
 * carries the same body, so it maps to the same key.
 */
export function signedDedupKey(payload: unknown, raw: Buffer): string {
  const p = (payload ?? {}) as {
    webhookEvent?: unknown;
    timestamp?: unknown;
    issue?: { id?: unknown; fields?: { updated?: unknown } };
    comment?: { id?: unknown; updated?: unknown };
    changelog?: { id?: unknown };
  };
  const parts = [
    p.webhookEvent,
    p.timestamp,
    p.issue?.id,
    p.comment?.id,
    p.comment?.updated ?? p.issue?.fields?.updated,
    p.changelog?.id,
  ];
  // Nothing identifying in the body: fall back to the body's own digest.
  if (parts.every((v) => v === undefined || v === null || v === "")) {
    return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  }
  return parts.map((v) => (v === undefined || v === null ? "" : String(v))).join("|");
}
