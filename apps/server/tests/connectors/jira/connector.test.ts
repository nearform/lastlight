import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "crypto";
import { Hono } from "hono";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { JiraWebhookConnector, verifyJiraSecretHeader, verifyJiraSignature } from "#src/connectors/jira/connector.js";
import type { JiraConfig } from "#src/config/config.js";
import { JiraApiError, type JiraClient, type JiraIssue } from "#src/engine/jira/client.js";
import type { EventEnvelope } from "#src/connectors/types.js";
import { ALICE, BOT, commentCreated } from "./fixtures.js";
import { JiraHealth } from "#src/engine/jira/health.js";

const SECRET = "whsecret";

const jira: JiraConfig = {
  siteUrl: "https://acme.atlassian.net",
  email: "bot@acme.com",
  apiToken: "tok",
  webhookSecret: SECRET,
  triggerLabel: "lastlight",
  allowedAccountIds: [ALICE],
  projects: { KAN: { repo: "acme/api" } },
  transitions: {},
  webhook: { url: null, name: null },
};

const issue: JiraIssue = {
  key: "KAN-1",
  summary: "Login is slow",
  description: null,
  labels: ["hold"],
  components: [],
  status: "To Do",
  issueType: null,
  priority: null,
};

function sign(body: string | Buffer): string {
  return "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
}

describe("verifyJiraSignature", () => {
  const body = Buffer.from('{"a":"café"}');
  it("accepts the HMAC of the raw bytes, rejects anything else", () => {
    expect(verifyJiraSignature(body, sign(body), SECRET)).toBe(true);
    expect(verifyJiraSignature(body, sign("x"), SECRET)).toBe(false);
    expect(verifyJiraSignature(body, "", SECRET)).toBe(false);
    expect(verifyJiraSignature(body, "sha256=short", SECRET)).toBe(false);
  });
});

describe("JiraWebhookConnector", () => {
  let app: Hono;
  let client: {
    myself: ReturnType<typeof vi.fn>;
    getIssue: ReturnType<typeof vi.fn>;
    getRecentComments: ReturnType<typeof vi.fn>;
    addComment: ReturnType<typeof vi.fn>;
  };
  let events: EventEnvelope[];
  let health: JiraHealth;

  beforeEach(() => {
    app = new Hono();
    health = new JiraHealth();
    client = {
      myself: vi.fn().mockResolvedValue({ accountId: BOT }),
      getIssue: vi.fn().mockResolvedValue(issue),
      getRecentComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue("1"),
    };
    events = [];
    const connector = new JiraWebhookConnector({
      jira,
      client: client as unknown as JiraClient,
      botName: "last-light",
      honoApp: app,
      health,
      retryDelaysMs: [0, 0],
    });
    connector.on("event", (e: EventEnvelope) => events.push(e));
  });

  function post(payload: unknown, headers: Record<string, string> = {}) {
    const body = JSON.stringify(payload);
    return app.request("/webhooks/jira", {
      method: "POST",
      headers: { "x-hub-signature": sign(body), "x-atlassian-webhook-identifier": "d-1", ...headers },
      body,
    });
  }

  const mention = () => commentCreated({ body: `[~accountid:${BOT}] why is login slow?` });

  it("401s a missing or bad signature, and emits nothing", async () => {
    expect((await post(mention(), { "x-hub-signature": "" })).status).toBe(401);
    expect((await post(mention(), { "x-hub-signature": sign("other") })).status).toBe(401);
    await new Promise((r) => setImmediate(r));
    expect(events).toHaveLength(0);
    // Counted for the dashboard (§11); a signed delivery isn't.
    expect(health.snapshot().signatureRejected.count).toBe(2);
    await post(mention());
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(health.snapshot().signatureRejected.count).toBe(2);
  });

  describe("an Automation rule's delivery: the secret in X-Lastlight-Secret (#501 phase 6)", () => {
    it("takes a delivery with the right secret and no signature, as a signed one", async () => {
      expect((await post(mention(), { "x-hub-signature": "", "x-lastlight-secret": SECRET })).status).toBe(200);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toMatchObject({ type: "ticket.comment", jira: { key: "KAN-1", commentId: "10100" } });
      expect(health.snapshot().signatureRejected.count).toBe(0);
    });

    it("401s a wrong, empty or partial secret, counting each", async () => {
      // (No trailing-space case: HTTP trims header values, so it arrives as the secret.)
      for (const secret of ["not-it", "", SECRET.slice(0, -1), `x${SECRET}`]) {
        expect((await post(mention(), { "x-hub-signature": "", "x-lastlight-secret": secret })).status).toBe(401);
      }
      await new Promise((r) => setImmediate(r));
      expect(events).toHaveLength(0);
      expect(health.snapshot().signatureRejected.count).toBe(4);
    });
  });

  it("verifyJiraSecretHeader matches only the whole secret, and never an empty one", () => {
    expect(verifyJiraSecretHeader(SECRET, SECRET)).toBe(true);
    expect(verifyJiraSecretHeader(SECRET.toUpperCase(), SECRET)).toBe(false);
    expect(verifyJiraSecretHeader("", "")).toBe(false);
    expect(verifyJiraSecretHeader("x", "")).toBe(false);
  });

  it("acks a signed delivery and emits a ticket.comment envelope", async () => {
    expect((await post(mention())).status).toBe(200);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const e = events[0];
    expect(e).toMatchObject({
      id: "jira-d-1",
      source: "jira",
      type: "ticket.comment",
      repo: "acme/api",
      sender: "Alice Example",
      body: "@last-light why is login slow?",
      title: "Login is slow",
      labels: ["hold"],
      authorAssociation: "MEMBER",
      jira: { site: "acme.atlassian.net", key: "KAN-1", accountId: ALICE, commentId: "10100" },
    });
    expect(e.issueNumber).toBeUndefined();
  });

  it("treats a repeated delivery id as a no-op", async () => {
    await post(mention());
    await post(mention());
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toHaveLength(1);
    expect(client.getIssue).toHaveBeenCalledTimes(1);
  });

  it("takes a replayed body for a repeat whatever identifier header it carries", async () => {
    await post(mention(), { "x-atlassian-webhook-identifier": "d-first" });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect((await post(mention(), { "x-atlassian-webhook-identifier": "d-other" })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toHaveLength(1);
    // A different event in the signed body (a later edit) is new.
    const edited = { ...mention(), timestamp: 1_796_000_000_001 };
    await post(edited, { "x-atlassian-webhook-identifier": "d-other" });
    await vi.waitFor(() => expect(events).toHaveLength(2));
  });

  it("answers 413 to a body over the cap, before checking its signature", async () => {
    const body = JSON.stringify({ pad: "x".repeat(1024 * 1024 + 1) });
    const res = await app.request("/webhooks/jira", {
      method: "POST",
      headers: { "x-hub-signature": sign(body) },
      body,
    });
    expect(res.status).toBe(413);
    expect(health.snapshot().signatureRejected.count).toBe(0);
  });

  it("reply() posts an ADF comment and never throws", async () => {
    await post(mention());
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await events[0].reply("**done**");
    // In the triggering comment's thread — a top-level comment roots its own.
    expect(client.addComment).toHaveBeenCalledWith("KAN-1", expect.objectContaining({ type: "doc" }), {
      parentId: "10100",
    });
    client.addComment.mockRejectedValueOnce(new Error("jira down"));
    await expect(events[0].reply("again")).resolves.toBeUndefined();
  });

  it("drops everything while the bot's accountId is unknown, and retries it", async () => {
    client.myself.mockRejectedValueOnce(new Error("401"));
    await post(mention(), { "x-atlassian-webhook-identifier": "d-a" });
    await vi.waitFor(() => expect(client.myself).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toHaveLength(0);
    await post(mention(), { "x-atlassian-webhook-identifier": "d-b" });
    await vi.waitFor(() => expect(events).toHaveLength(1));
  });

  it("retries a ticket read that failed transiently, and handles the event", async () => {
    // Jira already has its 200 and won't redeliver, so one blip mustn't lose the mention.
    client.getIssue.mockRejectedValueOnce(new JiraApiError("Jira 503", 503, ""));
    await post(mention());
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(client.getIssue).toHaveBeenCalledTimes(2);
  });

  it("drops the event without retrying when the read can't succeed (a 4xx)", async () => {
    client.getIssue.mockRejectedValueOnce(new JiraApiError("Jira 404", 404, ""));
    await post(mention());
    await vi.waitFor(() => expect(client.getIssue).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toHaveLength(0);
    expect(client.getIssue).toHaveBeenCalledTimes(1);
  });

  it("drops the event after three failed attempts, and still handles a redelivery of it", async () => {
    client.getIssue.mockRejectedValue(new Error("fetch failed"));
    await post(mention());
    await vi.waitFor(() => expect(client.getIssue).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toHaveLength(0);
    // The same delivery id again: not taken for a duplicate, since it was never handled.
    client.getIssue.mockResolvedValue(issue);
    await post(mention());
    await vi.waitFor(() => expect(events).toHaveLength(1));
  });
});

describe("JiraWebhookConnector — a comment that doesn't mention the bot (#501, 2b)", () => {
  function setup(opts: { waiting?: boolean | Error; recent?: unknown[]; comment?: unknown } = {}) {
    const app = new Hono();
    const client = {
      myself: vi.fn().mockResolvedValue({ accountId: BOT }),
      getIssue: vi.fn().mockResolvedValue(issue),
      getRecentComments: vi.fn().mockResolvedValue(opts.recent ?? []),
      getComment: vi.fn().mockResolvedValue(opts.comment ?? { id: "10100", body: { type: "doc", version: 1, content: [] } }),
      addComment: vi.fn().mockResolvedValue("1"),
    };
    const hasPendingReplyGate =
      opts.waiting === undefined
        ? undefined
        : vi.fn(async () => {
            if (opts.waiting instanceof Error) throw opts.waiting;
            return opts.waiting as boolean;
          });
    const events: EventEnvelope[] = [];
    const connector = new JiraWebhookConnector({
      jira,
      client: client as unknown as JiraClient,
      botName: "last-light",
      honoApp: app,
      retryDelaysMs: [0, 0],
      ...(hasPendingReplyGate ? { hasPendingReplyGate } : {}),
    });
    connector.on("event", (e: EventEnvelope) => events.push(e));
    const post = (payload: unknown) => {
      const body = JSON.stringify(payload);
      return app.request("/webhooks/jira", {
        method: "POST",
        headers: { "x-hub-signature": sign(body), "x-atlassian-webhook-identifier": "d-2" },
        body,
      });
    };
    return { client, events, post, hasPendingReplyGate };
  }
  const answer = () => commentCreated({ body: "Postgres, please" });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("is read and emitted while a run on the ticket waits for an answer", async () => {
    const s = setup({ waiting: true });
    await s.post(answer());
    await vi.waitFor(() => expect(s.events).toHaveLength(1));
    expect(s.hasPendingReplyGate).toHaveBeenCalledWith("jira:acme.atlassian.net:KAN-1");
    expect(s.events[0]).toMatchObject({ type: "ticket.comment", body: "Postgres, please" });
  });

  it("is dropped before the ticket is read when nothing waits, the lookup fails, or none is wired", async () => {
    for (const waiting of [false, new Error("db down"), undefined]) {
      const s = setup({ waiting });
      await s.post(answer());
      await settle();
      expect(s.events).toHaveLength(0);
      expect(s.client.getIssue).not.toHaveBeenCalled();
    }
  });

  it("reads the triggering comment on its own when it's outside the latest read, for its thread", async () => {
    const s = setup({ waiting: true, comment: { id: "10100", parentId: "10001", body: { type: "doc", version: 1, content: [] } } });
    await s.post(answer());
    await vi.waitFor(() => expect(s.events).toHaveLength(1));
    expect(s.client.getComment).toHaveBeenCalledWith("KAN-1", "10100");
    expect(s.events[0]!.jira?.threadRootId).toBe("10001");
  });
});
