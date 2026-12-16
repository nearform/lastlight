import { EventEmitter } from "events";
import { createHmac, timingSafeEqual } from "crypto";
import type { Hono } from "hono";
import type { Connector, EventEnvelope } from "../types.js";
import type { JiraConfig } from "../../config/config.js";
import { JiraApiError, JiraRateLimitError, type JiraClient } from "../../engine/jira/client.js";
import { markdownToAdf } from "../../engine/jira/adf.js";
import { logger } from "../../logging/logger.js";
import { buildJiraEnvelopeFields, screenJiraDelivery } from "./normalize.js";
import { JIRA_CONTEXT_COMMENTS } from "../../engine/jira/ticket-context.js";
import type { JiraHealth } from "../../engine/jira/health.js";

const log = logger("jira");

/** How many delivery ids to remember for dedup. */
const SEEN_LIMIT = 1000;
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
  private seen = new Set<string>();
  private seenOrder: string[] = [];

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
    app.post("/webhooks/jira", async (c) => {
      const raw = Buffer.from(await c.req.arrayBuffer());
      if (!verifyJiraSignature(raw, c.req.header("x-hub-signature") ?? "", this.cfg.jira.webhookSecret)) {
        this.cfg.health?.signatureRejected();
        return c.json({ error: "Invalid signature" }, 401);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return c.json({ error: "Invalid JSON" }, 400);
      }
      const deliveryId = c.req.header("x-atlassian-webhook-identifier") ?? fallbackDeliveryId(payload);
      if (this.markSeen(deliveryId)) return c.body(null, 200);
      // Ack now, work after: reading the ticket must not hold Jira's request.
      setImmediate(() => {
        this.handle(payload, deliveryId).catch((err) => log.error("Jira event handler error", { err }));
      });
      return c.body(null, 200);
    });
  }

  private async handle(payload: unknown, deliveryId: string): Promise<void> {
    const { jira, client, botName } = this.cfg;
    const botAccountId = await this.resolveBotAccountId();
    // Without our own id we can't drop our own events, so drop everything.
    if (!botAccountId) {
      log.warn("Dropping Jira event: the bot's accountId is unknown", { deliveryId });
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
      log.info("Dropped Jira event", { deliveryId, reason: screened.reason });
      return;
    }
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
          this.forget(deliveryId);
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
  private forget(id: string): void {
    if (!this.seen.delete(id)) return;
    const i = this.seenOrder.indexOf(id);
    if (i >= 0) this.seenOrder.splice(i, 1);
  }

  /** Record a delivery id; true if it was already seen (a redelivery). */
  private markSeen(id: string): boolean {
    if (this.seen.has(id)) return true;
    this.seen.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > SEEN_LIMIT) this.seen.delete(this.seenOrder.shift()!);
    return false;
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

/** A dedup key for a delivery with no identifier header: event + subject + timestamp. */
function fallbackDeliveryId(payload: unknown): string {
  const p = (payload ?? {}) as {
    webhookEvent?: string;
    timestamp?: number;
    issue?: { id?: string };
    comment?: { id?: string };
  };
  return `${p.webhookEvent}:${p.comment?.id ?? p.issue?.id}:${p.timestamp}`;
}
