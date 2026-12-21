import { App } from "@slack/bolt";
import { WebClient, type KnownBlock } from "@slack/web-api";
import { createHmac, timingSafeEqual } from "crypto";
import type { Hono } from "hono";
import { MessagingConnector } from "../messaging/base.js";
import type { SessionManager } from "../messaging/session-manager.js";
import type { MessagingConfig } from "../messaging/types.js";
import type { EventEnvelope } from "../types.js";
import type { SlackReactionEvent } from "../../engine/feedback/slack.js";
import { hasMarkdownImage, markdownToSlackBlocks, markdownToSlackMrkdwn } from "./mrkdwn.js";
import { logger } from "../../logging/logger.js";
import { slackSafe } from "../../notify/slack-safe.js";
import { SMALL_WEBHOOK_MAX_BODY_BYTES, webhookBodyLimit, webhookMaxBodyBytes } from "../webhook-ingress.js";

const log = logger("slack");

/**
 * A resolved approval-button click, handed to the app for routing. `envelope`
 * carries a `reply()` that posts a confirmation into the button's thread, so
 * the same approval-resolution path a typed `approve` uses can run unchanged.
 */
/** Per-message overrides for {@link SlackConnector.sendMessage}. */
export interface SendMessageOptions {
  /**
   * Whether Slack may expand the message's links into preview cards.
   *
   * Omitted (the default) leaves Slack's own behaviour alone, which is right
   * for a conversational reply: one shared link, one useful preview. Pass
   * `false` for a message whose links are a REFERENCE LIST rather than the
   * content — the repo digest cites several pull requests, and a preview card
   * per citation buries the six lines of actual summary.
   */
  unfurl?: boolean;
}

export interface SlackApprovalAction {
  decision: "approved" | "rejected";
  /** The paused workflow run id (the button's `value`). */
  workflowRunId: string;
  sender: string;
  envelope: EventEnvelope;
}

/** Rotating status messages shown while the agent is thinking */
const THINKING_MESSAGES = [
  "Thinking...",
  "Pondering the cosmos...",
  "Consulting the codebase...",
  "Rummaging through repos...",
  "Brewing a response...",
  "Crunching context...",
  "Reading between the lines...",
  "Warming up the neurons...",
  "Assembling thoughts...",
  "Almost there...",
];

export interface SlackConnectorConfig extends MessagingConfig {
  /** Bot User OAuth Token (xoxb-…) — used for all Web API calls (sending). */
  botToken: string;
  /** How events are received. */
  mode: "webhook" | "socket";
  /** App-Level Token for Socket Mode (xapp-…). Required when mode === "socket". */
  appToken?: string;
  /** Events API signing secret. Required when mode === "webhook". */
  signingSecret?: string;
  /** Channel ID for cron report delivery */
  deliveryChannel?: string;
  /**
   * Shared Hono app to mount `POST /webhooks/slack` on (webhook mode). This is
   * the same HTTP server the GitHub webhook + /api/chat already run on. Must be
   * present in webhook mode.
   */
  honoApp?: Hono;
  /**
   * TEST-ONLY: the Web API base URL (`startServer`'s `testing.slackApiUrl`, the
   * e2e harness's FakeSlack). Production passes nothing: `WebClient`'s default.
   */
  slackApiUrl?: string;
  /**
   * `SLACK_ALLOWED_WORKSPACE`: the workspace whose users may message the bot
   * and click its buttons, beside the bot's own (from `auth.test`). A team or
   * enterprise id (`T…` / `E…`) is matched; `*` admits every workspace; a
   * domain, or unset, leaves the bot's own workspace only. See
   * {@link SlackConnector.fromAllowedWorkspace}.
   */
  allowedWorkspace?: string;
}

/** A Slack team or enterprise id, as `SLACK_ALLOWED_WORKSPACE` may name one. */
const SLACK_TEAM_ID_RE = /^[TE][A-Z0-9]+$/;

/**
 * Slack connector. Two receive modes:
 *
 * - **webhook** (default/prod): the HTTP Events API. Slack POSTs to
 *   `/webhooks/slack`; we verify the signing-secret signature, answer the
 *   one-time url_verification handshake, dedup retries by `event_id`, and ack
 *   within Slack's 3s window while processing async. Slack retries failed
 *   deliveries, so this is at-least-once — it does not silently drop messages
 *   the way Socket Mode does.
 * - **socket** (dev fallback): Socket Mode over a WebSocket, no public URL
 *   needed. At-most-once; kept only for local development.
 *
 * Sending is identical in both modes via a `WebClient`.
 *
 * Behaviors:
 * - DMs: responds to every message (subscribe `message.im` in webhook mode)
 * - Channels: responds when @mentioned (subscribe `app_mention`), and to a
 *   plain reply in a thread the bot is already in (subscribe
 *   `message.channels` + `message.groups`; needs the bot's own user id, see
 *   `resolveBotIdentifier`)
 */
export class SlackConnector extends MessagingConnector {
  readonly name = "slack";
  /** Web API client for sending — used in both modes. */
  private web: WebClient;
  /** Bolt app — constructed only in socket mode, purely as the receiver. */
  private bolt: App | null = null;
  private slackConfig: SlackConnectorConfig;
  private userCache = new Map<string, string>(); // userId → username
  /** userId → the user's own team / enterprise, as `users.info` reports them. */
  private userWorkspaceCache = new Map<string, { teamId?: string; enterpriseId?: string }>();
  /** Bounded set of processed Events API delivery ids, to drop Slack retries. */
  private seenEventIds = new Set<string>();
  private seenEventOrder: string[] = [];
  /** App-provided hook that routes an approval button click into the dispatcher. */
  private approvalHandler?: (action: SlackApprovalAction) => Promise<void>;
  /** App-provided hook that turns an emoji reaction into a feedback signal. */
  private reactionHandler?: (event: SlackReactionEvent) => void;

  constructor(config: SlackConnectorConfig, sessionManager: SessionManager) {
    super(config, sessionManager);
    this.slackConfig = config;
    this.web = new WebClient(config.botToken, config.slackApiUrl ? { slackApiUrl: config.slackApiUrl } : {});

    if (config.mode === "socket") {
      if (!config.appToken) throw new Error("[slack] socket mode requires appToken");
      this.bolt = new App({
        token: config.botToken,
        appToken: config.appToken,
        socketMode: true,
      });
      this.setupSocketListeners();
    } else {
      if (!config.honoApp) {
        throw new Error(
          "[slack] webhook mode requires an HTTP server to mount /webhooks/slack on " +
          "(none available — is the GitHub webhook connector configured?). " +
          "Set SLACK_MODE=socket for a standalone Slack deployment.",
        );
      }
      if (!config.signingSecret) throw new Error("[slack] webhook mode requires signingSecret");
      this.mountWebhookRoute(config.honoApp);
    }
  }

  /**
   * Register the hook that routes an approval button click into the app's
   * dispatcher. Wired in `src/server.ts` (after the dispatch deps exist) to the
   * same `approval-response` resolution path as a typed `approve` / `reject`.
   */
  onApprovalAction(handler: (action: SlackApprovalAction) => Promise<void>): void {
    this.approvalHandler = handler;
    // Socket mode needs Bolt action listeners; webhook mode uses the HTTP route.
    if (this.bolt) this.setupInteractionListeners();
  }

  /**
   * Register the hook that scores an emoji reaction as a feedback signal
   * (issue #255). Requires the `reactions:read` bot scope and the
   * `reaction_added` / `reaction_removed` event subscriptions — without them
   * Slack simply never delivers, and this stays dormant.
   *
   * Deliberately NOT an `EventEnvelope`: a reaction is not a conversational
   * turn. Routing it through the registry would put it into the message
   * batcher, the classifier and the dispatch gate, all of which exist to decide
   * what work to do — and a 👍 asks for none.
   */
  onReactionAction(handler: (event: SlackReactionEvent) => void): void {
    this.reactionHandler = handler;
    // Socket mode subscribes per event type; webhook mode routes through
    // `dispatchSlackEvent`, which already sees everything.
    if (this.bolt) this.setupReactionListeners();
  }

  async start(): Promise<void> {
    await this.resolveBotIdentifier();
    await this.homeWorkspace();
    if (this.bolt) {
      await this.bolt.start();
      log.info("Connected via Socket Mode");
    } else {
      log.info("Listening via HTTP Events API at /webhooks/slack");
    }
  }

  /**
   * Learn the bot's own Slack user id (`auth.test`) when the caller didn't pass
   * one. A channel `message` event carries the mention only as `<@U…>` text, so
   * without the id the connector cannot tell an @mention (which `app_mention`
   * also delivers) from a plain thread reply — see `onMessageEvent`. Best-effort:
   * on failure, channel `message` events are ignored and mentions still work.
   */
  private async resolveBotIdentifier(): Promise<void> {
    if (this.config.botIdentifier) return;
    try {
      const res = await this.web.auth.test();
      if (typeof res.user_id === "string" && res.user_id) {
        this.config.botIdentifier = res.user_id;
        log.info("Resolved bot user id", { botUserId: res.user_id });
      }
    } catch (err: unknown) {
      log.warn("Could not resolve the bot user id — un-mentioned thread replies in channels will be ignored", { err });
    }
  }

  /** The bot's own workspace, from `auth.test`; retried on the next event when it failed. */
  private home: Promise<{ teamId?: string; enterpriseId?: string }> | null = null;

  private homeWorkspace(): Promise<{ teamId?: string; enterpriseId?: string }> {
    if (!this.home) {
      this.home = (async () => {
        try {
          const res = await this.web.auth.test();
          const teamId = typeof res.team_id === "string" && res.team_id ? res.team_id : undefined;
          const enterpriseId = typeof res.enterprise_id === "string" && res.enterprise_id ? res.enterprise_id : undefined;
          if (!teamId) throw new Error("auth.test named no team");
          return { teamId, ...(enterpriseId ? { enterpriseId } : {}) };
        } catch (err: unknown) {
          log.warn("Could not resolve the bot's workspace — events are admitted only from a team id in SLACK_ALLOWED_WORKSPACE", { err });
          this.home = null;
          return {};
        }
      })();
    }
    return this.home;
  }

  /**
   * Whether a sender's workspace may reach the bot. Slack delivers events and
   * clicks from every member of a channel the bot is in, including Slack
   * Connect users of other organisations, so an empty `SLACK_ALLOWED_USERS`
   * ("everyone") must still mean everyone in OUR workspace: the sender's team
   * (or enterprise) must be the bot's own or the configured team id, unless
   * `SLACK_ALLOWED_WORKSPACE` is `*` or `SLACK_ALLOWED_USERS` names the user.
   *
   * The sender's team is `userTeam` — a field naming the SENDER's own
   * workspace (`user_team` on an event, `user.team_id` on a click) — else
   * the team `users.info` reports for the user. Never the event's `team` /
   * `team.id`, which names the workspace the event happened in: ours, for a
   * Slack Connect user in a shared channel. The enterprise comes only from
   * `users.info`. Fails closed with no user, or when neither the home
   * workspace nor a team id is known.
   */
  private async fromAllowedWorkspace(userId: string, userTeam: string | undefined): Promise<boolean> {
    if (userId && this.config.allowedUsers.includes(userId)) return true;
    const want = this.slackConfig.allowedWorkspace?.trim();
    if (want === "*") return true;
    if (!userId) return false;
    const accepted = new Set<string>();
    if (want && SLACK_TEAM_ID_RE.test(want)) accepted.add(want);
    const home = await this.homeWorkspace();
    if (home.teamId) accepted.add(home.teamId);
    if (home.enterpriseId) accepted.add(home.enterpriseId);
    if (accepted.size === 0) {
      log.info("Ignoring a Slack user: the allowed workspace is unknown", { platformUserId: userId });
      return false;
    }
    if (userTeam && accepted.has(userTeam)) return true;
    const own = await this.userWorkspace(userId);
    const teamId = userTeam ?? own.teamId;
    const ok = (Boolean(teamId) && accepted.has(teamId!)) || (Boolean(own.enterpriseId) && accepted.has(own.enterpriseId!));
    if (!ok) log.info("Ignoring a Slack user from outside the allowed workspace", { platformUserId: userId, teamId, enterpriseId: own.enterpriseId });
    return ok;
  }

  /** The user's own team and enterprise from `users.info` (cached); empty when the read fails. */
  private async userWorkspace(userId: string): Promise<{ teamId?: string; enterpriseId?: string }> {
    const cached = this.userWorkspaceCache.get(userId);
    if (cached) return cached;
    try {
      const result = await this.web.users.info({ user: userId });
      const user = result.user as { team_id?: unknown; enterprise_user?: { enterprise_id?: unknown } } | undefined;
      const found = { teamId: str(user?.team_id), enterpriseId: str(user?.enterprise_user?.enterprise_id) };
      if (found.teamId || found.enterpriseId) this.userWorkspaceCache.set(userId, found);
      return found;
    } catch (err: unknown) {
      log.warn("Could not read a Slack user's workspace", { platformUserId: userId, err });
      return {};
    }
  }

  async stop(): Promise<void> {
    if (this.bolt) {
      await this.bolt.stop();
      log.info("Disconnected");
    }
    // Webhook mode shares the GitHub connector's HTTP server; nothing to stop.
  }

  /**
   * Post a message. When `blocks` are supplied they carry the rich rendering;
   * `text` is still sent as the notification preview + accessibility fallback
   * (Slack requires it and truncates it for the push/desktop notification).
   * When no explicit blocks are given but the text contains a markdown image,
   * the message is auto-promoted to Block Kit so the image renders inline (the
   * mrkdwn text path can only downgrade `![alt](url)` to a link); if Slack
   * rejects the generated blocks (e.g. an unreachable image URL) it falls back
   * to a plain-text post.
   */
  async sendMessage(
    channelId: string,
    threadId: string | null,
    text: string,
    blocks?: KnownBlock[],
    opts: SendMessageOptions = {},
  ): Promise<string | void> {
    const fallbackText = markdownToSlackMrkdwn(text);
    const autoBlocks = !blocks && hasMarkdownImage(text);
    const effectiveBlocks = blocks && blocks.length > 0
      ? blocks
      : autoBlocks
      ? markdownToSlackBlocks(text)
      : undefined;
    // Unfurling is per-message and OFF means both switches off: `unfurl_links`
    // governs text-ish targets, `unfurl_media` images and video, and a message
    // full of GitHub links trips whichever one Slack decides applies. Left
    // `undefined` by default so every existing caller keeps Slack's own
    // behaviour rather than silently losing previews.
    const unfurl = opts.unfurl === false ? { unfurl_links: false, unfurl_media: false } : {};
    try {
      const result = await this.web.chat.postMessage({
        channel: channelId,
        text: fallbackText,
        blocks: effectiveBlocks,
        thread_ts: threadId || undefined,
        ...unfurl,
      });
      return result.ts;
    } catch (err) {
      // Only auto-generated image blocks are worth retrying without — an
      // explicit-blocks caller owns its payload and should see the error.
      if (!autoBlocks) throw err;
      log.warn("Image blocks rejected, falling back to text", { err });
      const result = await this.web.chat.postMessage({
        channel: channelId,
        text: fallbackText,
        thread_ts: threadId || undefined,
        ...unfurl,
      });
      return result.ts;
    }
  }

  /**
   * Edit a previously-sent message in place (`chat.update`). Paired with the
   * `ts` returned by `sendMessage`, this powers the single in-place status
   * checklist (see `src/notify/transports/slack.ts`) so a workflow's progress
   * updates one message instead of flooding the thread. Note: `chat.update` is
   * silent — it does not re-notify — so a separate terminal message is posted
   * at the end for an actual ping.
   */
  async updateMessage(
    channelId: string,
    ts: string,
    text: string,
    blocks?: KnownBlock[],
  ): Promise<void> {
    const effectiveBlocks = blocks && blocks.length > 0
      ? blocks
      : hasMarkdownImage(text)
      ? markdownToSlackBlocks(text)
      : []; // empty array (not undefined) clears any prior blocks on update
    await this.web.chat.update({
      channel: channelId,
      ts,
      text: markdownToSlackMrkdwn(text),
      blocks: effectiveBlocks,
    });
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    try {
      await this.web.reactions.add({
        channel: channelId,
        timestamp: messageId,
        name: emoji,
      });
    } catch {
      // Reaction may already exist or be invalid — non-critical
    }
  }

  async showTyping(channelId: string, messageId: string, threadRootId: string): Promise<void> {
    // Use Slack's assistant.threads.setStatus with rotating fun messages.
    // thread_ts MUST be the thread root — passing the new reply's ts in an
    // existing thread silently errors and the indicator never shows.
    try {
      await this.web.assistant.threads.setStatus({
        channel_id: channelId,
        thread_ts: threadRootId,
        status: "Thinking...",
        loading_messages: THINKING_MESSAGES,
      });
    } catch {
      // Assistant API not available — fall back to an emoji reaction on
      // the user's actual message (not the thread root).
      await this.addReaction(channelId, messageId, "eyes");
    }
  }

  /** Clear the thinking status after processing completes */
  async clearTyping(channelId: string, threadId: string): Promise<void> {
    try {
      await this.web.assistant.threads.setStatus({
        channel_id: channelId,
        thread_ts: threadId,
        status: "",
      });
    } catch {
      // Non-critical — status will clear on its own
    }
  }

  // ── Webhook (HTTP Events API) receiver ─────────────────────────────────

  /**
   * Mount `POST /webhooks/slack` on the shared Hono app. Verifies the request
   * signature, handles the url_verification handshake, dedups retries, and
   * acks fast while processing the event asynchronously.
   */
  private mountWebhookRoute(app: Hono): void {
    // Slack payloads are small: refuse a large body before it is buffered or hashed.
    const limit = webhookBodyLimit(webhookMaxBodyBytes(SMALL_WEBHOOK_MAX_BODY_BYTES));
    app.post("/webhooks/slack", limit, async (c) => {
      const body = await c.req.text();
      const timestamp = c.req.header("x-slack-request-timestamp") || "";
      const signature = c.req.header("x-slack-signature") || "";
      if (!verifySlackSignature(body, timestamp, signature, this.slackConfig.signingSecret!)) {
        return c.json({ error: "Invalid signature" }, 401);
      }

      let payload: any;
      try {
        payload = JSON.parse(body);
      } catch {
        return c.json({ error: "Invalid JSON" }, 400);
      }

      // One-time handshake when (re)configuring the Request URL in the Slack app.
      if (payload.type === "url_verification") {
        return c.json({ challenge: payload.challenge });
      }

      if (payload.type === "event_callback") {
        const eventId = typeof payload.event_id === "string" ? payload.event_id : undefined;
        // Slack retries on any non-200 / >3s; dedup so a retry of an event we
        // already accepted is a no-op rather than a double-processed message.
        if (eventId && this.markSeen(eventId)) {
          return c.body(null, 200);
        }
        const event = payload.event;
        // Ack immediately, process async — never hold the response past 3s or
        // Slack will retry (and we'd handle it twice if it slipped past dedup).
        setImmediate(() => {
          this.dispatchSlackEvent(event).catch((err) =>
            log.error("Event handler error", { err }),
          );
        });
      }

      return c.body(null, 200);
    });

    // Interactivity endpoint — Slack POSTs button clicks here as a
    // form-encoded `payload=<json>` body (a DIFFERENT Request URL from the
    // Events API above, configured under the app's Interactivity settings).
    app.post("/webhooks/slack/interactions", limit, async (c) => {
      const body = await c.req.text();
      const timestamp = c.req.header("x-slack-request-timestamp") || "";
      const signature = c.req.header("x-slack-signature") || "";
      if (!verifySlackSignature(body, timestamp, signature, this.slackConfig.signingSecret!)) {
        return c.json({ error: "Invalid signature" }, 401);
      }
      const raw = new URLSearchParams(body).get("payload");
      if (!raw) return c.body(null, 200);
      let payload: any;
      try {
        payload = JSON.parse(raw);
      } catch {
        return c.json({ error: "Invalid JSON" }, 400);
      }
      // Ack within Slack's 3s window; resolve the gate asynchronously.
      setImmediate(() => {
        this.handleInteraction(payload).catch((err) =>
          log.error("Interaction handler error", { err }),
        );
      });
      return c.body(null, 200);
    });
  }

  /** Wire Bolt block-action listeners (socket mode) to the same handler. */
  private setupInteractionListeners(): void {
    if (!this.bolt) return;
    const handle = async ({ ack, body }: { ack: () => Promise<void>; body: unknown }) => {
      await ack();
      await this.handleInteraction(body).catch((err) =>
        log.error("Interaction handler error", { err }),
      );
    };
    this.bolt.action("approval_approve", handle);
    this.bolt.action("approval_reject", handle);
  }

  /**
   * Resolve an approval button click: rewrite the prompt message to a
   * button-free resolved state, then route the decision through the app's
   * approval handler (the same path as a typed `approve` / `reject`).
   */
  private async handleInteraction(payload: any): Promise<void> {
    if (!payload || payload.type !== "block_actions") return;
    const action = Array.isArray(payload.actions) ? payload.actions[0] : undefined;
    const actionId = action?.action_id as string | undefined;
    if (actionId !== "approval_approve" && actionId !== "approval_reject") return;

    const channelId = payload.channel?.id as string | undefined;
    const messageTs = payload.message?.ts as string | undefined;
    const threadTs = payload.message?.thread_ts as string | undefined;
    const workflowRunId = typeof action?.value === "string" ? action.value : "";

    // The allowlist (SLACK_ALLOWED_USERS) applies to a click exactly as it does
    // to a typed `approve`. Checked before dedup and before the prompt is
    // rewritten, so a refused click leaves the buttons in place for someone
    // who is allowed to press them.
    const clickerId = typeof payload.user?.id === "string" ? payload.user.id : "";
    // The clicker's own team only: `payload.team` is the workspace the click happened in.
    const clickerTeam = str(payload.user?.team_id);
    if (!this.isAllowedUser(clickerId) || !(await this.fromAllowedWorkspace(clickerId, clickerTeam))) {
      log.info("Ignoring approval click from a user outside the allowlist", {
        platformUserId: clickerId,
        actionId,
      });
      await this.postNotAuthorized(channelId, clickerId, threadTs || messageTs);
      return;
    }

    // Dedup Slack retries of the same interaction (at-least-once, like events).
    const dedupKey = `interaction:${payload.trigger_id ?? `${channelId}:${messageTs}:${actionId}`}`;
    if (this.markSeen(dedupKey)) return;
    if (!workflowRunId || !this.approvalHandler) return;

    const decision = actionId === "approval_approve" ? "approved" : "rejected";
    const sender = await this.resolveUsername(payload.user?.id ?? "");

    // Rewrite the original message so the buttons can't be clicked twice.
    await this.resolveApprovalMessage(payload, decision, sender).catch(() => {});

    // Build a minimal envelope whose reply() posts a confirmation in-thread.
    const replyThread = threadTs || messageTs || null;
    const envelope: EventEnvelope = {
      id: `slack-approval-${messageTs ?? workflowRunId}`,
      source: this.name,
      type: "message",
      sender,
      senderIsBot: false,
      body: decision === "approved" ? "approve" : "reject",
      raw: { channelId, threadId: replyThread, approvalAction: { decision, workflowRunId } },
      reply: async (msg: string) => {
        if (channelId) await this.sendMessage(channelId, replyThread, msg);
      },
      timestamp: new Date(),
    };
    await this.approvalHandler({ decision, workflowRunId, sender, envelope });
  }

  /**
   * Tell a refused clicker, privately, why nothing happened. Best-effort: an
   * ephemeral needs the channel and the user, and a failure here (the bot not
   * in the channel, a missing scope) must never surface as an error.
   */
  private async postNotAuthorized(
    channelId: string | undefined,
    userId: string,
    threadTs: string | undefined,
  ): Promise<void> {
    if (!channelId || !userId) return;
    try {
      await this.web.chat.postEphemeral({
        channel: channelId,
        user: userId,
        text: "You are not authorized to approve or reject Last Light runs.",
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
    } catch (err: unknown) {
      log.debug("Could not post the not-authorized notice", { err });
    }
  }

  /** Rewrite an approval prompt to a resolved, button-free state. */
  private async resolveApprovalMessage(
    payload: any,
    decision: "approved" | "rejected",
    sender: string,
  ): Promise<void> {
    const channel = payload.channel?.id as string | undefined;
    const ts = payload.message?.ts as string | undefined;
    if (!channel || !ts) return;
    const verb = decision === "approved" ? "✅ Approved" : "❌ Rejected";
    const original = Array.isArray(payload.message?.blocks) ? payload.message.blocks : [];
    // Drop the interactive actions block; append a resolution status line.
    const kept = original.filter((b: any) => b?.type !== "actions");
    // The name is a Slack profile field the clicker controls: escaped like any
    // other text we did not write.
    const status = `${verb} by ${slackSafe(sender, { noLinks: true })}`;
    await this.web.chat.update({
      channel,
      ts,
      text: status,
      blocks: [
        ...kept,
        { type: "context", elements: [{ type: "mrkdwn", text: status }] },
      ],
    });
  }

  /** Route a raw Events API `event` object to the right handler. */
  private async dispatchSlackEvent(event: any): Promise<void> {
    if (!event || typeof event !== "object") return;
    if (event.type === "message") {
      await this.onMessageEvent(event);
    } else if (event.type === "app_mention") {
      await this.onAppMention(event);
    } else if (event.type === "reaction_added" || event.type === "reaction_removed") {
      await this.onReactionEvent(event);
    }
  }

  /**
   * A raw `reaction_added` / `reaction_removed` event, from either mode.
   * Swallowing: recording a thumb must never surface as a webhook error, which
   * would make Slack retry it (webhook mode runs this after the ack). The
   * reacting user must be named and pass the same workspace check as a
   * message or a click.
   */
  private async onReactionEvent(event: SlackReactionEvent & { user_team?: unknown }): Promise<void> {
    if (!this.reactionHandler) return;
    try {
      const user = str(event?.user);
      if (!user) return;
      if (!(await this.fromAllowedWorkspace(user, str(event.user_team)))) return;
      this.reactionHandler(event);
    } catch (err: unknown) {
      log.warn("Reaction handler failed", { type: event?.type, err });
    }
  }

  /**
   * Record an Events API delivery id as seen. Returns true if it was already
   * seen (a Slack retry). Bounded to the most recent ~1000 ids.
   */
  private markSeen(eventId: string): boolean {
    if (this.seenEventIds.has(eventId)) return true;
    this.seenEventIds.add(eventId);
    this.seenEventOrder.push(eventId);
    if (this.seenEventOrder.length > 1000) {
      const evicted = this.seenEventOrder.shift();
      if (evicted) this.seenEventIds.delete(evicted);
    }
    return false;
  }

  // ── Socket Mode receiver (dev fallback) ────────────────────────────────

  private setupSocketListeners(): void {
    // Handle all message events (DMs, channels, groups)
    this.bolt!.message(async ({ message }) => {
      await this.onMessageEvent(message as any);
    });

    // Handle explicit @mentions (app_mention event)
    this.bolt!.event("app_mention", async ({ event }) => {
      await this.onAppMention(event as any);
    });
  }

  /**
   * Socket-mode reaction listeners. Webhook mode needs none — every event goes
   * through `dispatchSlackEvent` — but Bolt dispatches per subscribed type, so
   * the two modes wire up separately here exactly as messages and mentions do.
   */
  private setupReactionListeners(): void {
    if (!this.bolt) return;
    for (const type of ["reaction_added", "reaction_removed"] as const) {
      this.bolt.event(type, async ({ event }) => {
        await this.onReactionEvent(event as unknown as SlackReactionEvent);
      });
    }
  }

  // ── Shared event handling (both modes feed these) ──────────────────────

  /** A raw Slack `message` event (DM or channel). */
  private async onMessageEvent(msg: any): Promise<void> {
    // Log EVERY inbound message before any filtering. When a DM looks like it
    // "dropped" messages, this line tells us whether Slack delivered the event
    // at all and, if so, why we ignored it (a subtype like message_changed, a
    // bot_id, or empty text) — versus Slack never sending it. Debug: this is a
    // raw per-message protocol trace (fires for every inbound Socket Mode
    // event, filtered or not), not a business-meaningful lifecycle line.
    log.debug("Inbound message", {
      channel: msg.channel ?? null,
      ts: msg.ts ?? null,
      threadTs: msg.thread_ts ?? null,
      subtype: msg.subtype ?? null,
      botId: msg.bot_id ?? null,
      channelType: msg.channel_type ?? null,
      user: msg.user ?? null,
      hasText: Boolean(msg.text),
    });
    // Filter out non-standard message subtypes (edits, deletes, joins, etc.)
    if (msg.subtype) return;
    if (!msg.user || !msg.text) return;
    // Ignore bot messages
    if (msg.bot_id) return;

    const isDM = msg.channel_type === "im";
    if (!isDM) {
      // A channel `message` event (`message.channels` / `message.groups`) is
      // subscribed for ONE case: a reply in a thread the bot is already in,
      // without an @mention. A mention arrives a second time as `app_mention`,
      // which handles it — so drop it here, or the bot answers twice. With no
      // known bot id a mention can't be recognised, so drop them all.
      const botId = this.config.botIdentifier;
      if (!botId || msg.text.includes(`<@${botId}>`)) return;
      if (!msg.thread_ts) return;
    }

    // `user_team` is the sender's own workspace; `team` can name ours for a
    // Slack Connect message, so it is never read (users.info decides instead).
    if (!(await this.fromAllowedWorkspace(msg.user, str(msg.user_team)))) return;

    const username = await this.resolveUsername(msg.user);

    await this.handleIncomingMessage({
      platformUserId: msg.user,
      platformUsername: username,
      channelId: msg.channel,
      threadId: msg.thread_ts || null,
      messageId: msg.ts,
      text: msg.text,
      isDM,
      // Never a mention: in a channel those were dropped above, and in a DM
      // the flag is not read.
      isMention: false,
      raw: msg,
    });
  }

  /** A raw Slack `app_mention` event (always a channel mention). */
  private async onAppMention(event: any): Promise<void> {
    if (!event.user || !event.text) return;
    if (!(await this.fromAllowedWorkspace(event.user, str(event.user_team)))) return;

    const username = await this.resolveUsername(event.user);

    await this.handleIncomingMessage({
      platformUserId: event.user,
      platformUsername: username,
      channelId: event.channel,
      threadId: event.thread_ts || null,
      messageId: event.ts,
      text: event.text,
      isDM: false,
      isMention: true,
      raw: event,
    });
  }

  /**
   * Resolve a Slack user ID to an actor handle (cached): the Slack username.
   * A Slack user is never matched to a GitHub login by email (issue #205's
   * matching was removed): a Slack profile email is not proof of owning the
   * address, so it cannot vouch for a GitHub identity.
   */
  private async resolveUsername(userId: string): Promise<string> {
    const cached = this.userCache.get(userId);
    if (cached) return cached;

    try {
      const result = await this.web.users.info({ user: userId });
      const username = result.user?.name || result.user?.real_name || userId;
      this.userCache.set(userId, username);
      return username;
    } catch {
      return userId;
    }
  }
}

/** A non-empty string field, else undefined. */
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/**
 * Verify a Slack Events API request signature.
 *
 * Slack signs `v0:{timestamp}:{rawBody}` with the app's signing secret and
 * sends it as `x-slack-signature: v0=…`. We recompute and compare in constant
 * time, and reject requests whose timestamp is more than 5 minutes off (replay
 * protection). `now` is injectable for tests. Exported for unit testing.
 */
export function verifySlackSignature(
  body: string,
  timestamp: string,
  signature: string,
  signingSecret: string,
  now: number = Date.now(),
): boolean {
  if (!timestamp || !signature || !signingSecret) return false;
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(now / 1000 - ts) > 300) return false; // 5-minute replay window

  const expected = "v0=" + createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}
