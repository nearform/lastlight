import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JiraClient, JiraApiError, JiraRateLimitError, JiraTimeoutError, JiraAuthError } from "#src/engine/jira/client.js";

const myselfFixture = JSON.parse(
  readFileSync(resolve("tests/engine/jira/fixtures/myself.json"), "utf-8"),
) as { accountId: string };

const CREDS = { siteUrl: "https://acme.atlassian.net", email: "bot@acme.com", apiToken: "tok-123" };
const EXPECTED_AUTH = "Basic " + Buffer.from("bot@acme.com:tok-123").toString("base64");

interface Call {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body?: unknown;
}

// A fetch stub that records each call and replays programmed responses.
function stubFetch(responses: Array<{ status?: number; json?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  let i = 0;
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({
      url: String(url),
      method: init.method,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    // null, not "", so a 204 (no-body status) is a valid Response.
    const body = r.json !== undefined ? JSON.stringify(r.json) : null;
    return new Response(body, { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("JiraClient base URL + auth", () => {
  it("uses the site URL and basic auth for a classic token (no cloudId)", async () => {
    const f = stubFetch([{ json: myselfFixture }]);
    const me = await new JiraClient(CREDS, { fetch: f.impl }).myself();
    expect(me.accountId).toBe(myselfFixture.accountId);
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/myself");
    expect(f.calls[0].method).toBe("GET");
    expect(f.calls[0].headers.Authorization).toBe(EXPECTED_AUTH);
  });

  it("uses the gateway base when a cloudId is set (scoped token)", async () => {
    const f = stubFetch([{ json: myselfFixture }]);
    await new JiraClient({ ...CREDS, cloudId: "cid-7" }, { fetch: f.impl }).myself();
    expect(f.calls[0].url).toBe("https://api.atlassian.com/ex/jira/cid-7/rest/api/3/myself");
  });
});

describe("JiraClient issue reads/writes", () => {
  it("parses getIssue into the structured shape", async () => {
    const raw = {
      key: "PROJ-1",
      fields: {
        summary: "A ticket",
        description: { type: "doc", version: 1, content: [] },
        labels: ["lastlight"],
        components: [{ name: "Backend" }, {}],
        status: { name: "To Do" },
        issuetype: { name: "Bug" },
        priority: { name: "High" },
      },
    };
    const f = stubFetch([{ json: raw }]);
    const issue = await new JiraClient(CREDS, { fetch: f.impl }).getIssue("PROJ-1");
    expect(issue).toEqual({
      key: "PROJ-1",
      summary: "A ticket",
      description: { type: "doc", version: 1, content: [] },
      labels: ["lastlight"],
      components: ["Backend"],
      status: "To Do",
      issueType: "Bug",
      priority: "High",
    });
    expect(f.calls[0].url).toContain("/rest/api/3/issue/PROJ-1?fields=summary,description,labels,components,status,issuetype,priority");
  });

  it("getRecentComments reads newest first and returns them oldest first, keeping a reply's thread", async () => {
    const doc = { type: "doc", version: 1, content: [] };
    const f = stubFetch([
      {
        json: {
          comments: [
            { id: "102", parentId: 100, author: { accountId: "acc-2", displayName: "Grace" }, body: doc, created: "t2" },
            { id: "100", author: { accountId: "acc-1", displayName: "Ada" }, body: doc, created: "t1" },
          ],
        },
      },
    ]);
    const comments = await new JiraClient(CREDS, { fetch: f.impl }).getRecentComments("PROJ-1", 11);
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment?orderBy=-created&maxResults=11");
    expect(comments).toEqual([
      { id: "100", authorAccountId: "acc-1", authorName: "Ada", body: doc, created: "t1" },
      { id: "102", parentId: "100", authorAccountId: "acc-2", authorName: "Grace", body: doc, created: "t2" },
    ]);
  });

  it("deleteComment deletes by ticket and comment id", async () => {
    const f = stubFetch([{ status: 204 }]);
    await new JiraClient(CREDS, { fetch: f.impl }).deleteComment("PROJ-1", "100");
    expect(f.calls[0].method).toBe("DELETE");
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment/100");
  });

  it("editLabels adds and removes labels in one edit, and sends nothing for an empty edit", async () => {
    const f = stubFetch([{ status: 204 }]);
    const client = new JiraClient(CREDS, { fetch: f.impl });
    await client.editLabels("PROJ-1", { add: ["needs-info"], remove: ["needs-triage"] });
    await client.editLabels("PROJ-1", {});
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].method).toBe("PUT");
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1");
    expect(f.calls[0].body).toEqual({ update: { labels: [{ add: "needs-info" }, { remove: "needs-triage" }] } });
  });

  it("addComment posts an ADF body and returns the new id", async () => {
    const f = stubFetch([{ status: 201, json: { id: "555" } }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    const id = await new JiraClient(CREDS, { fetch: f.impl }).addComment("PROJ-1", body);
    expect(id).toBe("555");
    expect(f.calls[0].method).toBe("POST");
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment");
    expect(f.calls[0].body).toEqual({ body });
    expect(f.calls[0].headers["Content-Type"]).toBe("application/json");
  });

  describe("mentions: the bot's own only (#639)", () => {
    const mentioning = (...ids: string[]) => ({
      type: "doc" as const,
      version: 1,
      content: [{ type: "paragraph", content: ids.map((id) => ({ type: "mention", attrs: { id } })) }],
    });
    const self = myselfFixture.accountId;

    it("keeps a mention of its own account, makes any other plain text, and looks itself up once", async () => {
      const f = stubFetch([{ json: myselfFixture }, { status: 201, json: { id: "560" } }, { status: 204 }]);
      const client = new JiraClient(CREDS, { fetch: f.impl });
      await client.addComment("PROJ-1", mentioning(self, "ceo-9"));
      await client.updateComment("PROJ-1", "560", mentioning("ceo-9"));
      expect(f.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
        "GET /rest/api/3/myself",
        "POST /rest/api/3/issue/PROJ-1/comment",
        "PUT /rest/api/3/issue/PROJ-1/comment/560",
      ]);
      expect((f.calls[1].body as { body: unknown }).body).toEqual({
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: self } }, { type: "text", text: "[~accountid:ceo-9]" }] }],
      });
      expect((f.calls[2].body as { body: unknown }).body).toEqual({
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "[~accountid:ceo-9]" }] }],
      });
    });

    it("mentions nobody when it can't look itself up, and asks again next time", async () => {
      const f = stubFetch([{ status: 500, json: {} }, { status: 201, json: { id: "561" } }, { json: myselfFixture }, { status: 201, json: { id: "562" } }]);
      const client = new JiraClient(CREDS, { fetch: f.impl, sleep: async () => {} });
      await client.addComment("PROJ-1", mentioning(self));
      const posted = f.calls.filter((c) => c.method === "POST").map((c) => (c.body as { body: { content: Array<{ content: unknown[] }> } }).body.content[0].content);
      expect(posted[0]).toEqual([{ type: "text", text: `[~accountid:${self}]` }]);
      await client.addComment("PROJ-1", mentioning(self));
      const again = f.calls.filter((c) => c.method === "POST").map((c) => (c.body as { body: { content: Array<{ content: unknown[] }> } }).body.content[0].content);
      expect(again.at(-1)).toEqual([{ type: "mention", attrs: { id: self } }]);
    });
  });

  it("addComment with a parentId posts a reply in that thread, the id as a number", async () => {
    const f = stubFetch([{ status: 201, json: { id: "556" } }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    expect(await new JiraClient(CREDS, { fetch: f.impl }).addComment("PROJ-1", body, { parentId: "100" })).toBe("556");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].body).toEqual({ body, parentId: 100 });
  });

  it("addComment posts top-level when Jira refuses the parentId with a 400, rather than losing the comment", async () => {
    // parentId on create is undocumented: if Jira ever rejects it, degrade to today's behaviour.
    const f = stubFetch([{ status: 400, json: { errors: { parentId: "unknown field" } } }, { status: 201, json: { id: "557" } }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    expect(await new JiraClient(CREDS, { fetch: f.impl }).addComment("PROJ-1", body, { parentId: "100" })).toBe("557");
    expect(f.calls.map((c) => c.body)).toEqual([{ body, parentId: 100 }, { body }]);
  });

  it("addComment with a parentId still throws on anything but a 400", async () => {
    const f = stubFetch([{ status: 404, json: { errorMessages: ["Issue does not exist"] } }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    await expect(new JiraClient(CREDS, { fetch: f.impl }).addComment("PROJ-1", body, { parentId: "100" })).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  });

  it("getComment reads one comment, with its thread when it's a reply", async () => {
    const doc = { type: "doc", version: 1, content: [] };
    const f = stubFetch([{ json: { id: "105", parentId: 100, author: { accountId: "acc-2", displayName: "Grace" }, body: doc, created: "t" } }]);
    const c = await new JiraClient(CREDS, { fetch: f.impl }).getComment("PROJ-1", "105");
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment/105");
    expect(c).toEqual({ id: "105", parentId: "100", authorAccountId: "acc-2", authorName: "Grace", body: doc, created: "t" });
  });

  it("updateComment with notifyUsers: false asks Jira not to email watchers about the edit", async () => {
    const f = stubFetch([{ status: 200, json: {} }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    await new JiraClient(CREDS, { fetch: f.impl }).updateComment("PROJ-1", "100", body, { notifyUsers: false });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].method).toBe("PUT");
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment/100?notifyUsers=false");
    expect(f.calls[0].body).toEqual({ body });
  });

  it("updateComment without notifyUsers is a normal edit", async () => {
    const f = stubFetch([{ status: 200, json: {} }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    await new JiraClient(CREDS, { fetch: f.impl }).updateComment("PROJ-1", "100", body);
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment/100");
  });

  it.each([400, 403])("updateComment edits normally when Jira refuses notifyUsers=false with a %i, rather than losing the edit", async (status) => {
    const f = stubFetch([{ status, json: { errorMessages: ["no"] } }, { status: 200, json: {} }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    await new JiraClient(CREDS, { fetch: f.impl }).updateComment("PROJ-1", "100", body, { notifyUsers: false });
    expect(f.calls.map((c) => c.url)).toEqual([
      "https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment/100?notifyUsers=false",
      "https://acme.atlassian.net/rest/api/3/issue/PROJ-1/comment/100",
    ]);
  });

  it("updateComment with notifyUsers: false still throws on anything else", async () => {
    const f = stubFetch([{ status: 404, json: { errorMessages: ["Comment does not exist"] } }]);
    const body = { type: "doc" as const, version: 1, content: [] };
    await expect(
      new JiraClient(CREDS, { fetch: f.impl }).updateComment("PROJ-1", "100", body, { notifyUsers: false }),
    ).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  });

  it("transition posts the transition id", async () => {
    const f = stubFetch([{ status: 204 }]);
    await new JiraClient(CREDS, { fetch: f.impl }).transition("PROJ-1", "21");
    expect(f.calls[0].body).toEqual({ transition: { id: "21" } });
  });

  it("addRemoteLink carries a globalId so repeats upsert", async () => {
    const f = stubFetch([{ status: 201, json: {} }]);
    await new JiraClient(CREDS, { fetch: f.impl }).addRemoteLink("PROJ-1", {
      globalId: "lastlight:pr",
      url: "https://github.com/o/r/pull/1",
      title: "PR",
    });
    expect(f.calls[0].body).toEqual({
      globalId: "lastlight:pr",
      object: { url: "https://github.com/o/r/pull/1", title: "PR" },
    });
  });

  it("addLabels sends an add-only update", async () => {
    const f = stubFetch([{ status: 204 }]);
    await new JiraClient(CREDS, { fetch: f.impl }).addLabels("PROJ-1", ["a", "b"]);
    expect(f.calls[0].method).toBe("PUT");
    expect(f.calls[0].body).toEqual({ update: { labels: [{ add: "a" }, { add: "b" }] } });
  });
});

describe("JiraClient admin webhooks", () => {
  it("createWebhook posts name/url/events with jql filter and secret", async () => {
    const f = stubFetch([{ status: 201, json: { self: "x" } }]);
    await new JiraClient(CREDS, { fetch: f.impl }).createWebhook({
      name: "lastlight:test",
      url: "https://ll/webhooks/jira",
      events: ["jira:issue_created", "comment_created"],
      jql: "project in (KAN)",
      secret: "sh",
    });
    expect(f.calls[0].url).toBe("https://acme.atlassian.net/rest/webhooks/1.0/webhook");
    expect(f.calls[0].body).toEqual({
      name: "lastlight:test",
      url: "https://ll/webhooks/jira",
      events: ["jira:issue_created", "comment_created"],
      excludeBody: false,
      filters: { "issue-related-events-section": "project in (KAN)" },
      secret: "sh",
    });
  });
});

describe("JiraClient listWebhooks — response shape", () => {
  it("a non-list response fails with a clear message, not deep inside the reconcile", async () => {
    const f = stubFetch([{ json: { values: [] } }]);
    await expect(new JiraClient(CREDS, { fetch: f.impl }).listWebhooks()).rejects.toThrow(
      "Jira's webhook list wasn't a list (got object)",
    );
  });

  it("an entry with no url is kept with url \"\" instead of crashing later", async () => {
    const f = stubFetch([{ json: [{ name: "odd", id: 5 }, { name: "ok", url: "https://x/hook", id: 6 }] }]);
    const list = await new JiraClient(CREDS, { fetch: f.impl }).listWebhooks();
    expect(list.map((w) => w.url)).toEqual(["", "https://x/hook"]);
  });
});

describe("JiraClient error + rate-limit handling", () => {
  it("throws JiraApiError on a non-2xx", async () => {
    const f = stubFetch([{ status: 404, json: { message: "no" } }]);
    await expect(new JiraClient(CREDS, { fetch: f.impl }).getIssue("X-9")).rejects.toMatchObject({
      name: "JiraApiError",
      status: 404,
    });
  });

  it("turns a 401 into JiraAuthError (still a JiraApiError) and reports it first (§11)", async () => {
    const onAuthError = vi.fn();
    const f = stubFetch([{ status: 401, json: { message: "Unauthorized" } }]);
    const err = await new JiraClient(CREDS, { fetch: f.impl, onAuthError }).myself().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JiraAuthError);
    expect(err).toBeInstanceOf(JiraApiError);
    expect(err).toMatchObject({ status: 401 });
    expect(onAuthError).toHaveBeenCalledOnce();
  });

  it("doesn't report other failures as an auth error", async () => {
    const onAuthError = vi.fn();
    const f = stubFetch([{ status: 403, json: {} }]);
    await expect(new JiraClient(CREDS, { fetch: f.impl, onAuthError }).myself()).rejects.toMatchObject({ status: 403 });
    expect(onAuthError).not.toHaveBeenCalled();
  });

  it("retries a 429 within the wait bound, then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    const f = stubFetch([
      { status: 429, headers: { "retry-after": "0" } },
      { json: myselfFixture },
    ]);
    const me = await new JiraClient(CREDS, { fetch: f.impl, sleep }).myself();
    expect(me.accountId).toBe(myselfFixture.accountId);
    expect(f.calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("terminates instead of spinning when 429 Retry-After is 0", async () => {
    // Regression: wait=0 left `waited` at 0, so the bound never tripped.
    const sleep = vi.fn(async () => {});
    const f = stubFetch([{ status: 429, headers: { "retry-after": "0" } }]);
    await expect(
      new JiraClient(CREDS, { fetch: f.impl, sleep, maxRetryWaitMs: 1500 }).myself(),
    ).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(sleep).toHaveBeenCalledTimes(1); // floored to 1s, so the 1.5s bound trips on the 2nd 429
  });

  it("terminates when 429 Retry-After is a past HTTP date", async () => {
    // The other half of the reviewer's finding: a past date gives a negative
    // `at - now`, which must still floor to a positive wait so `waited` advances.
    const sleep = vi.fn(async () => {});
    const pastDate = new Date(Date.now() - 60_000).toUTCString();
    const f = stubFetch([{ status: 429, headers: { "retry-after": pastDate } }]);
    await expect(
      new JiraClient(CREDS, { fetch: f.impl, sleep, maxRetryWaitMs: 1500 }).myself(),
    ).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(sleep).toHaveBeenCalledTimes(1); // floored to 1s, so the 1.5s bound trips on the 2nd 429
  });

  it("backs off exponentially (1s, 2s, 4s…) rather than hammering a flat floor", async () => {
    // The waits DOUBLE (capped), so a persistent 429 is retried a handful of
    // times, not ~once a second. A flat floor would be [1000, 1000, 1000, 1000].
    // `sleep` is mocked, so the bound is pure arithmetic — nothing actually waits.
    const sleep = vi.fn(async (_ms: number) => {});
    const f = stubFetch([{ status: 429, headers: { "retry-after": "0" } }]);
    await expect(
      new JiraClient(CREDS, { fetch: f.impl, sleep, maxRetryWaitMs: 60_000 }).myself(),
    ).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(sleep.mock.calls.slice(0, 4).map((c) => c[0])).toEqual([1000, 2000, 4000, 8000]);
  });

  it("honours a genuine Retry-After over the backoff floor", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const f = stubFetch([{ status: 429, headers: { "retry-after": "30" } }, { json: myselfFixture }]);
    // A 30s hint only fits under a bound larger than the small run-path default.
    await new JiraClient(CREDS, { fetch: f.impl, sleep, maxRetryWaitMs: 60_000 }).myself();
    expect(sleep).toHaveBeenCalledWith(30_000); // the 30s hint wins over the 1s first backoff
  });

  it("aborts a hung request with JiraTimeoutError instead of stalling (#517 review)", async () => {
    // A fetch that never resolves on its own but honours the abort signal — the
    // shape of a hung Jira. The per-request timeout must abort it so the run
    // doesn't stall (spec decision 8: a Jira outage never fails *or stalls* a run).
    const hangingFetch = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_res, reject) => {
        init.signal?.addEventListener("abort", () => reject((init.signal as AbortSignal).reason));
      })) as unknown as typeof fetch;
    await expect(
      new JiraClient(CREDS, { fetch: hangingFetch, requestTimeoutMs: 20 }).myself(),
    ).rejects.toBeInstanceOf(JiraTimeoutError);
  });

  it("types a timeout during the BODY read as JiraTimeoutError too (#517 review)", async () => {
    // The fetch resolves, but reading the response body hangs — the same abort
    // signal covers it, so this must surface JiraTimeoutError, not a raw
    // TimeoutError DOMException, for callers that branch on the type.
    const bodyHangFetch = ((_url: string, init: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((_res, reject) => {
            init.signal?.addEventListener("abort", () => reject((init.signal as AbortSignal).reason));
          }),
      } as unknown as Response)) as unknown as typeof fetch;
    await expect(
      new JiraClient(CREDS, { fetch: bodyHangFetch, requestTimeoutMs: 20 }).myself(),
    ).rejects.toBeInstanceOf(JiraTimeoutError);
  });

  it("gives up with JiraRateLimitError when 429 exceeds the wait bound", async () => {
    const sleep = vi.fn(async () => {});
    const f = stubFetch([{ status: 429, headers: { "retry-after": "600" } }]);
    await expect(
      new JiraClient(CREDS, { fetch: f.impl, sleep, maxRetryWaitMs: 1000 }).myself(),
    ).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(sleep).not.toHaveBeenCalled();
  });
});
