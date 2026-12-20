import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "crypto";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { GitHubWebhookConnector } from "#src/connectors/github-webhook.js";
import { ReplayCache, webhookMaxBodyBytes, GITHUB_WEBHOOK_MAX_BODY_BYTES } from "#src/connectors/webhook-ingress.js";
import { setRuntimeConfig, resetRuntimeConfigForTests, type LastLightConfig } from "#src/config/config.js";

const SECRET = "test-webhook-secret";
const REPO = "acme/widgets";
const sign = (body: string) => "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");

const prBody = JSON.stringify({
  action: "opened",
  repository: { full_name: REPO },
  sender: { login: "a-human", type: "User" },
  pull_request: { number: 7, title: "x", body: "", labels: [], user: { login: "a-human" } },
});

function headers(body: string, delivery?: string): Record<string, string> {
  return {
    "x-hub-signature-256": sign(body),
    "x-github-event": "pull_request",
    "content-type": "application/json",
    ...(delivery ? { "x-github-delivery": delivery } : {}),
  };
}

describe("GitHub webhook ingress — body cap", () => {
  it("answers 413 to a declared body over the cap, even a correctly signed one", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", maxBodyBytes: 64 });
    const body = JSON.stringify({ zen: "x".repeat(200) });
    const res = await conn.honoApp.request("/webhooks/github", { method: "POST", headers: headers(body, "d1"), body });
    expect(res.status).toBe(413);
  });

  it("answers 413 to a streamed body once it passes the cap, without reading the rest", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", maxBodyBytes: 64 });
    let pulled = 0;
    const chunk = new TextEncoder().encode("y".repeat(40));
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulled++;
        if (pulled > 100) ctrl.close();
        else ctrl.enqueue(chunk);
      },
    });
    const res = await conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: { ...headers("{}", "d2"), "transfer-encoding": "chunked" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    // Refused at the second 40-byte chunk; the stream may have buffered one ahead.
    expect(pulled).toBeLessThan(5);
  });

  it("reads the cap from WEBHOOK_MAX_BODY_BYTES, ignoring a value that isn't a positive integer", () => {
    expect(webhookMaxBodyBytes(GITHUB_WEBHOOK_MAX_BODY_BYTES, {})).toBe(25 * 1024 * 1024);
    expect(webhookMaxBodyBytes(10, { WEBHOOK_MAX_BODY_BYTES: "2048" })).toBe(2048);
    for (const bad of ["0", "-1", "abc", "1.5"]) expect(webhookMaxBodyBytes(10, { WEBHOOK_MAX_BODY_BYTES: bad })).toBe(10);
  });
});

describe("GitHub webhook ingress — bodies read before the signature check", () => {
  /** A body that streams nothing until `release()`, and says when it was first read. */
  function heldBody(text: string) {
    let started!: () => void;
    const read = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stream = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        started();
        await gate;
        ctrl.enqueue(new TextEncoder().encode(text));
        ctrl.close();
      },
    }, { highWaterMark: 0 }); // pulled only when the handler reads it
    return { stream, read, release };
  }
  const postStream = (conn: GitHubWebhookConnector, body: ReadableStream<Uint8Array>, signedAs: string, delivery: string) =>
    conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: { ...headers(signedAs, delivery), "transfer-encoding": "chunked" },
      body,
      duplex: "half",
    } as RequestInit);

  it("answers 503 while the in-flight unauthenticated bodies are at the limit, and takes the next once one finishes", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", maxInflightBodies: 1 });
    const held = heldBody("{}");
    const first = postStream(conn, held.stream, "signed-for-another-body", "h1");
    await held.read;
    const refused = await conn.honoApp.request("/webhooks/github", { method: "POST", headers: headers("{}", "h2"), body: "{}" });
    expect(refused.status).toBe(503);
    held.release();
    expect((await first).status).toBe(401); // unsigned for the body it sent: rejected, slot freed
    const next = await conn.honoApp.request("/webhooks/github", { method: "POST", headers: { ...headers("{}", "h3"), "x-hub-signature-256": "sha256=00" }, body: "{}" });
    expect(next.status).toBe(401);
  });

  it("gives up on a body that has not arrived by the read deadline, answering 408 and freeing its slot", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", maxInflightBodies: 1, bodyReadDeadlineMs: 20 });
    const held = heldBody("{}"); // never released
    expect((await postStream(conn, held.stream, "{}", "s1")).status).toBe(408);
    const next = await conn.honoApp.request("/webhooks/github", { method: "POST", headers: { ...headers("{}", "s2"), "x-hub-signature-256": "sha256=00" }, body: "{}" });
    expect(next.status).toBe(401);
  });
});

describe("GitHub webhook ingress — repeated delivery ids", () => {
  beforeEach(() => setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig));
  afterEach(() => resetRuntimeConfigForTests());

  function setup() {
    let now = 1_000_000;
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", now: () => now });
    const emitted: unknown[] = [];
    conn.on("event", (e) => emitted.push(e));
    const post = (body: string, delivery?: string) =>
      conn.honoApp.request("/webhooks/github", { method: "POST", headers: headers(body, delivery), body });
    const postRaw = (body: string, h: Record<string, string>) =>
      conn.honoApp.request("/webhooks/github", { method: "POST", headers: h, body });
    const flush = () => new Promise((r) => setImmediate(r));
    return { post, postRaw, emitted, flush, advance: (ms: number) => (now += ms) };
  }

  it("acknowledges a repeat of a handled delivery with 200 and emits nothing for it", async () => {
    const s = setup();
    expect((await s.post(prBody, "abc")).status).toBe(202);
    const again = await s.post(prBody, "abc");
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ duplicate: true });
    await s.flush();
    expect(s.emitted).toHaveLength(1);
  });

  it("handles the id again once 24 hours have passed", async () => {
    const s = setup();
    await s.post(prBody, "abc");
    s.advance(24 * 60 * 60 * 1000);
    expect((await s.post(prBody, "abc")).status).toBe(202);
    await s.flush();
    expect(s.emitted).toHaveLength(2);
  });

  it("forgets a delivery it didn't handle, so a redelivery of it is processed", async () => {
    const s = setup();
    expect((await s.post("not json", "bad")).status).toBe(400);
    expect((await s.post(prBody, "bad")).status).toBe(202);
  });

  it("drops a repeat of a handled body under a fresh delivery id", async () => {
    const s = setup();
    expect((await s.post(prBody, "first")).status).toBe(202);
    const again = await s.post(prBody, "fresh-id");
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ duplicate: true });
    // And with no delivery id at all.
    expect((await s.post(prBody)).status).toBe(200);
    await s.flush();
    expect(s.emitted).toHaveLength(1);
  });

  it("handles a different body under a fresh id", async () => {
    const s = setup();
    expect((await s.post(prBody, "one")).status).toBe(202);
    const other = prBody.replace('"number":7', '"number":8');
    expect((await s.post(other, "two")).status).toBe(202);
    await s.flush();
    expect(s.emitted).toHaveLength(2);
  });

  it("handles the body again once 24 hours have passed", async () => {
    const s = setup();
    await s.post(prBody, "one");
    s.advance(24 * 60 * 60 * 1000);
    expect((await s.post(prBody, "two")).status).toBe(202);
  });

  it("forgets both the id and the body of a delivery it didn't handle", async () => {
    const s = setup();
    // An event whose normalisation answers 4xx is not handled: neither key is kept.
    expect((await s.post("not json", "bad")).status).toBe(400);
    expect((await s.post("not json", "bad-2")).status).toBe(400);
    expect((await s.post("not json", "bad")).status).toBe(400);
  });

  it("never records the id of a delivery whose signature fails", async () => {
    const s = setup();
    // A forged copy carrying an id must not burn that id for the real delivery.
    const bad = await s.postRaw(prBody, { ...headers(prBody, "real"), "x-hub-signature-256": sign("other") });
    expect(bad.status).toBe(401);
    expect((await s.post(prBody, "real")).status).toBe(202);
  });
});

describe("ReplayCache", () => {
  it("evicts the oldest key past its size cap", () => {
    const c = new ReplayCache(60_000, 3, () => 0);
    for (const k of ["a", "b", "c", "d"]) expect(c.checkAndMark(k)).toBe(false);
    expect(c.size).toBe(3);
    expect(c.checkAndMark("a")).toBe(false); // evicted, so new again
    expect(c.checkAndMark("d")).toBe(true);
  });

  it("expires keys older than its ttl", () => {
    let t = 0;
    const c = new ReplayCache(100, 10, () => t);
    c.checkAndMark("a");
    t = 99;
    expect(c.checkAndMark("a")).toBe(true);
    t = 100;
    expect(c.checkAndMark("a")).toBe(false);
  });
});
