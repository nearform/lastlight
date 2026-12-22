/** No session token in a URL: the login handoff redeems a code by POST, and SSE sends the token as a header. */
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exchangeLoginCode, listenForLoginCode, sameState } from "../src/login-handoff.js";
import { followSSE } from "../src/cli-format.js";

describe("exchangeLoginCode", () => {
  it("POSTs the code with the CLI's state as the nonce and returns the token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ token: "tok-1" }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await exchangeLoginCode("https://ll.example", "code-1", "state-1", fetchImpl)).toBe("tok-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://ll.example/admin/api/auth/exchange");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ code: "code-1", nonce: "state-1" });
  });

  it("throws when the server refuses the code", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 400 })) as unknown as typeof fetch;
    await expect(exchangeLoginCode("https://ll.example", "c", "s", fetchImpl)).rejects.toThrow(/refused the login code/);
  });
});

describe("sameState", () => {
  it("matches only the identical string", () => {
    expect(sameState("abc123", "abc123")).toBe(true);
    expect(sameState("abc124", "abc123")).toBe(false);
    expect(sameState("abc", "abc123")).toBe(false);
    expect(sameState("", "abc123")).toBe(false);
    expect(sameState(null, "abc123")).toBe(false);
    expect(sameState(undefined, "abc123")).toBe(false);
  });
});

describe("listenForLoginCode", () => {
  it("binds to 127.0.0.1 and ignores a callback with the wrong state, then takes the right one", async () => {
    const listener = await listenForLoginCode("s-good", { timeoutMs: 60_000 });
    try {
      expect(listener.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      let settled = false;
      void listener.code.then(() => (settled = true), () => (settled = true));
      const stray = await fetch(`${listener.callbackUrl}?code=planted&state=s-bad`);
      expect(stray.status).toBe(400);
      const noState = await fetch(`${listener.callbackUrl}?code=planted`);
      expect(noState.status).toBe(400);
      expect(settled).toBe(false);
      const real = await fetch(`${listener.callbackUrl}?code=real-code&state=s-good`);
      expect(real.status).toBe(200);
      expect(await real.text()).not.toContain("real-code");
      expect(await listener.code).toBe("real-code");
    } finally {
      await listener.close();
    }
  });

  it("gives up after too many callbacks with the wrong state", async () => {
    const listener = await listenForLoginCode("s-good", { timeoutMs: 60_000, maxStray: 2 });
    const outcome = listener.code.then(
      () => "resolved",
      (err: Error) => err.message,
    );
    try {
      await fetch(`${listener.callbackUrl}?code=a&state=x`);
      await fetch(`${listener.callbackUrl}?code=b&state=y`);
      expect(await outcome).toMatch(/wrong state/);
    } finally {
      await listener.close();
    }
  });
});

describe("followSSE", () => {
  let server: http.Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  it("sends the token as a bearer header and keeps it out of the URL", async () => {
    let seen: { url?: string; auth?: string } = {};
    server = http.createServer((req, res) => {
      seen = { url: req.url, auth: req.headers.authorization };
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      res.end("data: hello\n\n");
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    const events: string[] = [];
    await followSSE(`http://127.0.0.1:${port}/admin/api/sessions/abc/stream?since=-1`, "tok-2", (d) => events.push(d));
    expect(events).toEqual(["hello"]);
    expect(seen.auth).toBe("Bearer tok-2");
    expect(seen.url).toBe("/admin/api/sessions/abc/stream?since=-1");
  });
});
