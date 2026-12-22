import { describe, it, expect, beforeEach, vi } from "vitest";
import { createHmac } from "crypto";
import { Hono } from "hono";

// src/connectors/slack/connector.ts now logs connect/disconnect/delivery
// diagnostics via the pino LoggerPort instead of console — mock the logger
// module so the suite's stderr stays free of real pino JSON (no assertions
// here depend on the logged content).
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});
import { SlackConnector, verifySlackSignature } from "#src/connectors/slack/connector.js";
import { SessionManager } from "#src/connectors/messaging/session-manager.js";
import type { StateDb } from "#src/state/db.js";
import type { EventEnvelope } from "#src/connectors/types.js";
import { makeTestDb } from "../../helpers/state-db.js";

function sign(secret: string, ts: string, body: string): string {
  return "v0=" + createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
}

describe("verifySlackSignature", () => {
  const secret = "shhh-signing-secret";
  const body = JSON.stringify({ type: "event_callback", event: { type: "message" } });
  const now = 1_700_000_000_000; // fixed clock (ms)
  const ts = String(Math.floor(now / 1000));

  it("accepts a correctly signed, fresh request", () => {
    expect(verifySlackSignature(body, ts, sign(secret, ts, body), secret, now)).toBe(true);
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(verifySlackSignature(body, ts, sign("other-secret", ts, body), secret, now)).toBe(false);
  });

  it("rejects a tampered body", () => {
    expect(verifySlackSignature(body + "x", ts, sign(secret, ts, body), secret, now)).toBe(false);
  });

  it("rejects a stale timestamp (replay protection)", () => {
    const stale = String(Math.floor(now / 1000) - 600); // 10 minutes old
    expect(verifySlackSignature(body, stale, sign(secret, stale, body), secret, now)).toBe(false);
  });

  it("rejects missing signature or timestamp", () => {
    expect(verifySlackSignature(body, "", "", secret, now)).toBe(false);
    expect(verifySlackSignature(body, ts, "", secret, now)).toBe(false);
  });
});

describe("SlackConnector webhook receiver", () => {
  const secret = "shhh-signing-secret";
  let app: Hono;
  let conn: SlackConnector;
  let db: StateDb;
  let events: EventEnvelope[];

  function headers(body: string): Record<string, string> {
    const ts = String(Math.floor(Date.now() / 1000));
    return {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sign(secret, ts, body),
    };
  }

  const post = (body: string, hdrs?: Record<string, string>) =>
    app.request("/webhooks/slack", { method: "POST", headers: hdrs ?? headers(body), body });

  beforeEach(async () => {
    app = new Hono();
    db = await makeTestDb();
    const sm = new SessionManager(db.client);
    conn = new SlackConnector(
      {
        botToken: "xoxb-test",
        mode: "webhook",
        signingSecret: secret,
        honoApp: app,
        allowedUsers: [],
        botIdentifier: "",
      },
      sm,
    );
    // Stub the Web API client so nothing hits the network during processing.
    (conn as any).web = {
      auth: { test: async () => ({ user_id: "UBOT", team_id: "T1" }) },
      users: { info: async () => ({ user: { name: "alice", team_id: "T1" } }) },
      assistant: { threads: { setStatus: async () => {} } },
      reactions: { add: async () => {} },
      chat: { postMessage: async () => ({ ts: "x" }), update: async () => {} },
    };
    events = [];
    conn.on("event", (e: EventEnvelope) => events.push(e));
  });

  it("answers the url_verification handshake", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc123" });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: "abc123" });
  });

  it("answers 413 to a correctly signed body over the cap, on both routes", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "x".repeat(1024 * 1024) });
    expect((await post(body)).status).toBe(413);
    const res = await app.request("/webhooks/slack/interactions", { method: "POST", headers: headers(body), body });
    expect(res.status).toBe(413);
  });

  it("rejects a request with a bad signature", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const res = await post(body, {
      "content-type": "application/json",
      "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
      "x-slack-signature": "v0=deadbeef",
    });
    expect(res.status).toBe(401);
  });

  it("acks and emits an EventEnvelope for a DM message event", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "Ev1",
      event: { type: "message", channel: "D1", channel_type: "im", user: "U1", team: "T1", ts: "1.1", text: "hello" },
    });
    const res = await post(body);
    expect(res.status).toBe(200);

    // Processing is async (setImmediate) — let it run.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(events).toHaveLength(1);
    expect(events[0].source).toBe("slack");
    expect(events[0].body).toBe("hello");
  });

  it("dedupes Slack retries by event_id", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "Ev-dup",
      event: { type: "message", channel: "D1", channel_type: "im", user: "U1", team: "T1", ts: "2.2", text: "once" },
    });

    expect((await post(body)).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(events).toHaveLength(1);

    // Same event_id again (a Slack retry) → acked but NOT reprocessed.
    expect((await post(body)).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(events).toHaveLength(1);
  });

  it("ignores message subtypes and bot messages", async () => {
    const edited = JSON.stringify({
      type: "event_callback",
      event_id: "Ev2",
      event: { type: "message", subtype: "message_changed", channel: "D1", channel_type: "im", user: "U1", ts: "3.3", text: "edit" },
    });
    const bot = JSON.stringify({
      type: "event_callback",
      event_id: "Ev3",
      event: { type: "message", channel: "D1", channel_type: "im", bot_id: "B1", ts: "4.4", text: "from a bot" },
    });
    await post(edited);
    await post(bot);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(events).toHaveLength(0);
  });

  describe("channel thread replies (message.channels / message.groups)", () => {
    const settle = async () => {
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    };
    let n = 0;
    const deliver = (event: Record<string, unknown>) =>
      post(JSON.stringify({ type: "event_callback", event_id: `EvC${++n}`, event }));

    const mention = { type: "app_mention", channel: "G1", user: "U1", team: "T1", ts: "10.1", text: "<@UBOT> any open issues?" };
    // Slack sends a channel mention TWICE once message.* is subscribed.
    const mentionAsMessage = { ...mention, type: "message", channel_type: "group" };
    const reply = { type: "message", channel: "G1", channel_type: "group", user: "U1", team: "T1", ts: "10.2", thread_ts: "10.1", text: "Ok, thanks!" };

    beforeEach(() => {
      (conn as any).web.auth = { test: async () => ({ user_id: "UBOT", team_id: "T1" }) };
    });

    it("start() resolves the bot's user id from auth.test", async () => {
      await conn.start();
      expect((conn as any).config.botIdentifier).toBe("UBOT");
    });

    it("answers an un-mentioned reply in a thread the bot is in", async () => {
      await conn.start();
      await deliver(mention);
      await settle();
      await deliver(reply);
      await settle();
      expect(events.map((e) => e.body)).toEqual(["any open issues?", "Ok, thanks!"]);
      expect(events[1].raw).toMatchObject({ threadId: "10.1" });
    });

    it("handles a channel mention once, though Slack delivers it as message AND app_mention", async () => {
      await conn.start();
      await deliver(mentionAsMessage);
      await deliver(mention);
      await settle();
      expect(events).toHaveLength(1);
    });

    it("answers a follow-up @mention inside its own thread once, not twice", async () => {
      await conn.start();
      await deliver(mention);
      await settle();
      const followUp = { ...mention, ts: "10.3", thread_ts: "10.1", text: "<@UBOT> and closed ones?" };
      await deliver({ ...followUp, type: "message", channel_type: "group" });
      await deliver(followUp);
      await settle();
      expect(events.map((e) => e.body)).toEqual(["any open issues?", "and closed ones?"]);
    });

    it("ignores a reply in a thread the bot is not in, and top-level chatter", async () => {
      await conn.start();
      await deliver(reply);
      await deliver({ ...reply, ts: "11.1", thread_ts: undefined, text: "unrelated" });
      await settle();
      expect(events).toHaveLength(0);
    });

    it("ignores every channel message when the bot id could not be resolved", async () => {
      (conn as any).web.auth = { test: async () => { throw new Error("invalid_auth"); } };
      // No home team either, so the workspace comes from the configured team id.
      (conn as any).slackConfig.allowedWorkspace = "T1";
      await conn.start();
      await deliver(mention);
      await settle();
      await deliver(mentionAsMessage);
      await deliver(reply);
      await settle();
      // The app_mention still works; neither message event gets through.
      expect(events).toHaveLength(1);
    });
  });

  it("sends both text fallback and blocks when blocks are provided", async () => {
    let payload: any;
    (conn as any).web.chat.postMessage = async (p: any) => {
      payload = p;
      return { ts: "9.9" };
    };
    const blocks = [{ type: "header", text: { type: "plain_text", text: "hi" } }] as any;
    await conn.sendMessage("C1", "T1", "**bold** fallback", blocks);
    expect(payload.text).toBe("*bold* fallback"); // converted mrkdwn fallback
    expect(payload.blocks).toEqual(blocks);
    expect(payload.thread_ts).toBe("T1");
  });

  it("omits blocks (text only) when none are provided", async () => {
    let payload: any;
    (conn as any).web.chat.postMessage = async (p: any) => {
      payload = p;
      return { ts: "9.9" };
    };
    await conn.sendMessage("C1", null, "plain");
    expect(payload.blocks).toBeUndefined();
    expect(payload.text).toBe("plain");
  });

  it("leaves unfurling to Slack by default — an existing caller loses no previews", async () => {
    let payload: any;
    (conn as any).web.chat.postMessage = async (p: any) => {
      payload = p;
      return { ts: "9.9" };
    };
    await conn.sendMessage("C1", "T1", "see https://github.com/acme/widgets/pull/1");
    expect(payload).not.toHaveProperty("unfurl_links");
    expect(payload).not.toHaveProperty("unfurl_media");
  });

  it("disables BOTH unfurl switches when a caller opts out", async () => {
    // Both, not just `unfurl_links`: the two govern different target types
    // (text-ish vs image/video) and a message full of GitHub links trips
    // whichever one Slack decides applies.
    let payload: any;
    (conn as any).web.chat.postMessage = async (p: any) => {
      payload = p;
      return { ts: "9.9" };
    };
    await conn.sendMessage("C1", null, "digest", undefined, { unfurl: false });
    expect(payload.unfurl_links).toBe(false);
    expect(payload.unfurl_media).toBe(false);
  });

  it("keeps the opt-out on the text-only retry path", async () => {
    // The image-block fallback re-posts; without carrying the flags through,
    // a digest that tripped that path would unfurl after all.
    const calls: any[] = [];
    (conn as any).web.chat.postMessage = async (p: any) => {
      calls.push(p);
      if (p.blocks) throw new Error("invalid_blocks");
      return { ts: "9.9" };
    };
    await conn.sendMessage("C1", null, "![x](https://bad/img.png)", undefined, { unfurl: false });
    expect(calls).toHaveLength(2);
    expect(calls[1].unfurl_links).toBe(false);
    expect(calls[1].unfurl_media).toBe(false);
  });

  it("auto-promotes a markdown image to an image block", async () => {
    let payload: any;
    (conn as any).web.chat.postMessage = async (p: any) => {
      payload = p;
      return { ts: "9.9" };
    };
    await conn.sendMessage("C1", null, "look: ![logo](https://ex.com/l.png)");
    const image = payload.blocks?.find((b: any) => b.type === "image");
    expect(image?.image_url).toBe("https://ex.com/l.png");
    // Notification fallback still carries the (link-downgraded) text.
    expect(payload.text).toContain("<https://ex.com/l.png|logo>");
  });

  it("falls back to plain text when Slack rejects the auto image blocks", async () => {
    const calls: any[] = [];
    (conn as any).web.chat.postMessage = async (p: any) => {
      calls.push(p);
      if (p.blocks) throw new Error("invalid_blocks");
      return { ts: "9.9" };
    };
    const ts = await conn.sendMessage("C1", null, "![x](https://bad/img.png)");
    expect(ts).toBe("9.9");
    expect(calls).toHaveLength(2); // first with blocks (threw), retry text-only
    expect(calls[1].blocks).toBeUndefined();
  });

  // ── Interactivity (approval buttons) ──────────────────────────────────────
  const approvePayload = (overrides: Record<string, unknown> = {}) => ({
    type: "block_actions",
    trigger_id: "trig-1",
    team: { id: "T1" },
    user: { id: "U1", team_id: "T1" },
    channel: { id: "C1" },
    message: {
      ts: "100.1",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "approve?" } },
        { type: "actions", elements: [] },
      ],
    },
    actions: [{ action_id: "approval_approve", value: "run-xyz" }],
    ...overrides,
  });

  const postInteraction = (obj: unknown, hdrs?: Record<string, string>) => {
    const body = "payload=" + encodeURIComponent(JSON.stringify(obj));
    return app.request("/webhooks/slack/interactions", {
      method: "POST",
      headers: hdrs ?? headers(body),
      body,
    });
  };

  const settle = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  it("routes a valid approval button click to the approval handler", async () => {
    const actions: any[] = [];
    conn.onApprovalAction(async (a) => { actions.push(a); });
    const res = await postInteraction(approvePayload());
    expect(res.status).toBe(200);
    await settle();
    expect(actions).toHaveLength(1);
    expect(actions[0].decision).toBe("approved");
    expect(actions[0].workflowRunId).toBe("run-xyz");
  });

  it("escapes the clicker's name in the rewritten approval message", async () => {
    const updates: any[] = [];
    (conn as any).web.users.info = async () => ({ user: { real_name: "<!channel> <@U9>", team_id: "T1" } });
    (conn as any).web.chat.update = async (p: any) => { updates.push(p); };
    conn.onApprovalAction(async () => {});
    await postInteraction(approvePayload({ trigger_id: "t-esc" }));
    await settle();
    expect(updates).toHaveLength(1);
    const context = updates[0].blocks.at(-1).elements[0].text as string;
    for (const text of [updates[0].text as string, context]) {
      expect(text).not.toContain("<!channel>");
      expect(text).not.toContain("<@U9>");
      expect(text).toContain("&lt;!channel&gt;");
    }
  });

  it("routes a reject click with the rejected decision", async () => {
    const actions: any[] = [];
    conn.onApprovalAction(async (a) => { actions.push(a); });
    await postInteraction(
      approvePayload({ actions: [{ action_id: "approval_reject", value: "run-9" }], trigger_id: "t2" }),
    );
    await settle();
    expect(actions[0].decision).toBe("rejected");
    expect(actions[0].workflowRunId).toBe("run-9");
  });

  it("rejects an interaction with a bad signature", async () => {
    conn.onApprovalAction(async () => {});
    const res = await postInteraction(approvePayload(), {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
      "x-slack-signature": "v0=bad",
    });
    expect(res.status).toBe(401);
  });

  describe("the workspace an event comes from", () => {
    const external = { team: "TEXT", user_team: "TEXT" };
    const dm = (id: string, extra: Record<string, unknown>) =>
      post(JSON.stringify({
        type: "event_callback",
        event_id: id,
        event: { type: "message", channel: "D1", channel_type: "im", user: "UEXT", ts: `${id}.1`, text: "hi", ...extra },
      }));
    const externalClick = (trigger: string) =>
      approvePayload({ trigger_id: trigger, team: { id: "TEXT" }, user: { id: "UEXT", team_id: "TEXT" } });

    it("refuses a message and an approval click from a user of another workspace (Slack Connect)", async () => {
      const actions: any[] = [];
      conn.onApprovalAction(async (a) => { actions.push(a); });
      await dm("EvX1", external);
      // `user_team` names the sender's own workspace even when `team` is ours.
      await dm("EvX2", { team: "T1", user_team: "TEXT" });
      await postInteraction(externalClick("tx1"));
      await settle();
      await settle();
      expect(events).toHaveLength(0);
      expect(actions).toHaveLength(0);
    });

    it("admits another workspace's user only when SLACK_ALLOWED_USERS names them, or the workspace is `*`", async () => {
      const actions: any[] = [];
      conn.onApprovalAction(async (a) => { actions.push(a); });
      (conn as any).config.allowedUsers = ["UEXT"];
      await dm("EvX3", external);
      await postInteraction(externalClick("tx2"));
      await settle();
      await settle();
      expect(events).toHaveLength(1);
      expect(actions).toHaveLength(1);

      (conn as any).config.allowedUsers = [];
      (conn as any).slackConfig.allowedWorkspace = "*";
      await dm("EvX4", external);
      await settle();
      await settle();
      expect(events).toHaveLength(2);
    });

    it("judges a sender without `user_team` by their own team from users.info, never by the event's `team` (messages, mentions, clicks, reactions)", async () => {
      // The sender's home team as Slack reports it for the user.
      (conn as any).web.users.info = async ({ user }: { user: string }) =>
        ({ user: { name: user, team_id: user === "UEXT" ? "TEXT" : "T1" } });
      const actions: any[] = [];
      conn.onApprovalAction(async (a) => { actions.push(a); });
      const reactions: any[] = [];
      conn.onReactionAction((e) => { reactions.push(e); });
      const reaction = (id: string, user: string | undefined) =>
        post(JSON.stringify({
          type: "event_callback",
          event_id: id,
          team_id: "T1",
          event: { type: "reaction_added", ...(user ? { user } : {}), reaction: "+1", item: { type: "message", channel: "C1", ts: "1.1" }, event_ts: "2.2" },
        }));

      // `team` names our workspace; the sender is not from it.
      await dm("EvY1", { team: "T1" });
      await post(JSON.stringify({
        type: "event_callback",
        event_id: "EvY2",
        event: { type: "app_mention", channel: "C1", user: "UEXT", team: "T1", ts: "EvY2.1", text: "<@UBOT> build" },
      }));
      await postInteraction(approvePayload({ trigger_id: "ty1", team: { id: "T1" }, user: { id: "UEXT" } }));
      await reaction("EvY3", "UEXT");
      await reaction("EvY4", undefined);
      await settle();
      await settle();
      expect(events).toHaveLength(0);
      expect(actions).toHaveLength(0);
      expect(reactions).toHaveLength(0);

      // A sender of our own workspace, the same way, still gets through.
      await post(JSON.stringify({
        type: "event_callback",
        event_id: "EvY5",
        event: { type: "message", channel: "D1", channel_type: "im", user: "U1", team: "T1", ts: "EvY5.1", text: "hi" },
      }));
      await reaction("EvY6", "U1");
      await settle();
      await settle();
      expect(events).toHaveLength(1);
      expect(reactions).toHaveLength(1);
    });

    it("refuses everyone when the home workspace is unknown and no team id is configured", async () => {
      (conn as any).web.auth = { test: async () => { throw new Error("invalid_auth"); } };
      await dm("EvX5", { team: "T1" });
      await settle();
      await settle();
      expect(events).toHaveLength(0);
    });
  });

  it("dedupes a retried interaction (same trigger_id) — routes once", async () => {
    const actions: any[] = [];
    conn.onApprovalAction(async (a) => { actions.push(a); });
    await postInteraction(approvePayload());
    await settle();
    await postInteraction(approvePayload()); // Slack retry, identical trigger_id
    await settle();
    expect(actions).toHaveLength(1);
  });
});

// A Slack actor is its Slack username: never matched to a GitHub login by the
// profile email.
describe("SlackConnector actor resolution", () => {
  it("resolves a Slack user to their Slack username", async () => {
    const db = await makeTestDb();
    const conn = new SlackConnector(
      { botToken: "xoxb-test", mode: "socket", appToken: "xapp-test", botIdentifier: "" } as never,
      new SessionManager(db.client),
    );
    (conn as any).web = {
      users: { info: async () => ({ user: { name: "slackname", real_name: "Real Name", profile: { email: "dev@corp.com" } } }) },
    };
    expect(await (conn as any).resolveUsername("U555")).toBe("slackname");
  });
});
