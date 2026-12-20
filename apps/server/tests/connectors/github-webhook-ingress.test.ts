import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "crypto";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { GitHubWebhookConnector } from "#src/connectors/github-webhook.js";
import { ReplayCache, webhookMaxBodyBytes, webhookUnverifiedBodyBudgetBytes, GITHUB_WEBHOOK_MAX_BODY_BYTES } from "#src/connectors/webhook-ingress.js";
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

describe("GitHub webhook ingress — bytes buffered before the signature check", () => {
  beforeEach(() => setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig));
  afterEach(() => resetRuntimeConfigForTests());

  /**
   * A chunked body that sends `first` at once, then nothing until `release()`
   * (when it sends `rest` and ends) or `fail()` (the client went away).
   * `sent` resolves once the first chunk has been read.
   */
  function slowBody(first: string, rest = "") {
    let sentFirst!: () => void;
    const sent = new Promise<void>((r) => (sentFirst = r));
    let release!: () => void;
    let fail!: () => void;
    const gate = new Promise<"go" | "fail">((r) => {
      release = () => r("go");
      fail = () => r("fail");
    });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        pulls++;
        if (pulls === 1) {
          ctrl.enqueue(new TextEncoder().encode(first));
          return;
        }
        sentFirst();
        if ((await gate) === "fail") {
          ctrl.error(new Error("client went away"));
          return;
        }
        if (rest) ctrl.enqueue(new TextEncoder().encode(rest));
        ctrl.close();
      },
    }, { highWaterMark: 0 }); // pulled only when the handler reads it
    return { stream, sent, release, fail };
  }
  const postStream = (conn: GitHubWebhookConnector, body: ReadableStream<Uint8Array>, signedAs: string, delivery: string) =>
    conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: { ...headers(signedAs, delivery), "transfer-encoding": "chunked" },
      body,
      duplex: "half",
    } as RequestInit);
  const unsigned = (conn: GitHubWebhookConnector, body: string, delivery: string) =>
    conn.honoApp.request("/webhooks/github", { method: "POST", headers: { ...headers(body, delivery), "x-hub-signature-256": "sha256=00" }, body });

  it("serves a signed delivery while many slow unsigned bodies are still arriving", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]" });
    const slow = Array.from({ length: 40 }, () => slowBody("{"));
    const pending = slow.map((s, i) => postStream(conn, s.stream, "not-this-body", `slow-${i}`));
    await Promise.all(slow.map((s) => s.sent));
    const res = await conn.honoApp.request("/webhooks/github", { method: "POST", headers: headers(prBody, "real"), body: prBody });
    expect(res.status).toBe(202);
    for (const s of slow) s.release();
    expect((await Promise.all(pending)).map((r) => r.status)).toEqual(slow.map(() => 401));
  });

  it("answers 503 to a body whose bytes would pass the budget, by chunk or by declared length", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", unverifiedBodyBudgetBytes: 100 });
    const held = slowBody("x".repeat(80));
    const first = postStream(conn, held.stream, "x", "h1");
    await held.sent;
    // Declared 50 bytes: refused before a byte is read.
    const declared = await unsigned(conn, "y".repeat(50), "h2");
    expect([declared.status, declared.headers.get("retry-after")]).toEqual([503, "5"]);
    // Chunked, 30 bytes: refused at the chunk that passes the budget.
    const overflow = slowBody("z".repeat(30), "");
    expect((await postStream(conn, overflow.stream, "z", "h3")).status).toBe(503);
    // What still fits is read.
    expect((await unsigned(conn, "w".repeat(20), "h4")).status).toBe(401);
    held.release();
    expect((await first).status).toBe(401);
  });

  it("gives the bytes back when a body completes, times out or its client goes away", async () => {
    const budget = 100;
    const fits = (conn: GitHubWebhookConnector, delivery: string) => unsigned(conn, "q".repeat(budget), delivery);

    const completes = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", unverifiedBodyBudgetBytes: budget });
    const a = slowBody("a".repeat(60), "a".repeat(10));
    const pa = postStream(completes, a.stream, "a", "c1");
    await a.sent;
    expect((await fits(completes, "c2")).status).toBe(503);
    a.release();
    expect((await pa).status).toBe(401);
    expect((await fits(completes, "c3")).status).toBe(401);

    const timesOut = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", unverifiedBodyBudgetBytes: budget, bodyReadDeadlineMs: 20 });
    const b = slowBody("b".repeat(60)); // never released
    expect((await postStream(timesOut, b.stream, "b", "t1")).status).toBe(408);
    expect((await fits(timesOut, "t2")).status).toBe(401);

    const abandons = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: "bot[bot]", unverifiedBodyBudgetBytes: budget });
    const d = slowBody("d".repeat(60));
    const pd = postStream(abandons, d.stream, "d", "a1");
    await d.sent;
    expect((await fits(abandons, "a2")).status).toBe(503);
    d.fail();
    expect((await pd).status).toBe(400);
    expect((await fits(abandons, "a3")).status).toBe(401);
  });

  it("reads the budget from WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES, ignoring a value that isn't a positive integer", () => {
    expect(webhookUnverifiedBodyBudgetBytes(undefined, {})).toBe(64 * 1024 * 1024);
    expect(webhookUnverifiedBodyBudgetBytes(10, { WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES: "4096" })).toBe(4096);
    for (const bad of ["0", "-1", "abc", "1.5"]) expect(webhookUnverifiedBodyBudgetBytes(10, { WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES: bad })).toBe(10);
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
