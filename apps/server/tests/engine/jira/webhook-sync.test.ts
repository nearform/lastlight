import { describe, it, expect, vi } from "vitest";
import { JiraRateLimitError, type JiraClient, type JiraWebhook, type JiraWebhookSpec } from "#src/engine/jira/client.js";
import type { JiraConfig } from "#src/config/config.js";
import {
  runWebhookSync,
  webhookCreds,
  WebhookCredsError,
  WEBHOOK_SYNC_MAX_RETRY_WAIT_MS,
} from "#src/engine/jira/webhook-sync.js";
import { WEBHOOK_EVENTS } from "#src/engine/jira/webhook-reconcile.js";

const NAME = "ll-test";
const WH_URL = "https://ll.example.com/webhooks/jira";

function jiraConfig(): JiraConfig {
  return {
    siteUrl: "https://site.atlassian.net",
    email: "bot@acme.com",
    apiToken: "scoped-tok",
    webhookSecret: "s3cr3t",
    triggerLabel: "lastlight",
    allowedAccountIds: [],
    projects: { KAN: { repo: "acme/widgets" } },
    transitions: {},
    webhook: { url: WH_URL, name: NAME },
  };
}

function fakeClient(existing: JiraWebhook[]) {
  const client = {
    listWebhooks: vi.fn(async () => existing),
    createWebhook: vi.fn(async (_spec: JiraWebhookSpec) => ({ self: "https://site/rest/webhooks/1.0/webhook/1" })),
    updateWebhook: vi.fn(async (_id: string, _spec: JiraWebhookSpec) => {}),
    deleteWebhook: vi.fn(async (_id: string) => {}),
  };
  return client;
}

function ours(over: Partial<JiraWebhook> = {}): JiraWebhook {
  return {
    name: NAME,
    url: WH_URL,
    events: [...WEBHOOK_EVENTS],
    self: "https://site/rest/webhooks/1.0/webhook/42",
    filters: { "issue-related-events-section": 'project in ("KAN")' },
    ...over,
  };
}

async function run(existing: JiraWebhook[], apply: boolean) {
  const client = fakeClient(existing);
  const res = await runWebhookSync(jiraConfig(), { apply }, {
    client: client as unknown as JiraClient,
  });
  return { client, res };
}

describe("runWebhookSync", () => {
  it("status (apply:false) only lists — never writes — but still reports the plan", async () => {
    const client = fakeClient([]);
    const onPlan = vi.fn();
    const res = await runWebhookSync(jiraConfig(), { apply: false, onPlan }, { client: client as unknown as JiraClient });
    expect(onPlan).toHaveBeenCalledOnce();
    expect(client.listWebhooks).toHaveBeenCalledOnce();
    expect(client.createWebhook).not.toHaveBeenCalled();
    expect(client.updateWebhook).not.toHaveBeenCalled();
    expect(client.deleteWebhook).not.toHaveBeenCalled();
    expect(res.plan.action).toBe("create");
    expect(res.applied).toBe(false);
  });

  it("sync creates when the webhook is missing, with the desired spec", async () => {
    const { client, res } = await run([], true);
    expect(client.createWebhook).toHaveBeenCalledOnce();
    const spec = client.createWebhook.mock.calls[0]![0];
    expect(spec).toMatchObject({
      name: NAME,
      url: WH_URL,
      jql: 'project in ("KAN")',
      secret: "s3cr3t",
    });
    expect(res.applied).toBe(true);
  });

  it("sync updates by id, keeping the current name and sending the full spec incl. secret", async () => {
    const { client } = await run([ours({ name: "renamed by an admin", events: [], isSigned: false })], true);
    expect(client.updateWebhook).toHaveBeenCalledOnce();
    const [id, spec] = client.updateWebhook.mock.calls[0]!;
    expect(id).toBe("42"); // from self
    expect(spec.name).toBe("renamed by an admin"); // a UI rename isn't undone
    expect(spec.events).toEqual([...WEBHOOK_EVENTS]);
    expect(spec.secret).toBe("s3cr3t");
    expect(client.createWebhook).not.toHaveBeenCalled();
  });

  it("sync rewrites an inexact url (trailing slash) to the configured one", async () => {
    const { client } = await run([ours({ url: `${WH_URL}/` })], true);
    expect(client.updateWebhook).toHaveBeenCalledOnce();
    expect(client.updateWebhook.mock.calls[0]![1].url).toBe(WH_URL);
  });

  it("sync still updates a matching webhook, to set the secret (Jira can't show it to compare)", async () => {
    const { client, res } = await run([ours()], true);
    expect(res.plan.changed).toEqual([]);
    expect(client.updateWebhook).toHaveBeenCalledOnce();
    expect(client.updateWebhook.mock.calls[0]![0]).toBe("42");
    expect(client.updateWebhook.mock.calls[0]![1]).toMatchObject({ secret: "s3cr3t" });
    expect(client.createWebhook).not.toHaveBeenCalled();
    expect(client.deleteWebhook).not.toHaveBeenCalled();
    expect(res.applied).toBe(true);
  });

  it("status writes nothing, even though sync would set the secret", async () => {
    const { client, res } = await run([ours()], false);
    expect(client.updateWebhook).not.toHaveBeenCalled();
    expect(res.applied).toBe(false);
  });
});

describe("runWebhookSync — our webhook has no id", () => {
  // Jira listed the webhook at our url without a `self`, so there's no id to
  // address an update to.
  const noId = (over: Partial<JiraWebhook> = {}) => ours({ self: undefined, ...over });

  it("sync refuses an update it can't address, and writes nothing — the plan is still reported", async () => {
    const client = fakeClient([noId({ events: ["comment_created"] })]);
    const onPlan = vi.fn();
    await expect(
      runWebhookSync(jiraConfig(), { apply: true, onPlan }, { client: client as unknown as JiraClient }),
    ).rejects.toThrow(/needs an update \(events\) but Jira returned no id/);
    expect(onPlan).toHaveBeenCalledOnce();
    expect(client.createWebhook).not.toHaveBeenCalled();
    expect(client.updateWebhook).not.toHaveBeenCalled();
    expect(client.deleteWebhook).not.toHaveBeenCalled();
  });

  it("status still reports it rather than throwing", async () => {
    const { res } = await run([noId({ events: [] })], false);
    expect(res.plan.action).toBe("update");
    expect(res.plan.id).toBeUndefined();
    expect(res.applied).toBe(false);
  });

  it("sync refuses even when nothing else differs — it can't set the secret", async () => {
    const client = fakeClient([noId()]);
    await expect(
      runWebhookSync(jiraConfig(), { apply: true }, { client: client as unknown as JiraClient }),
    ).rejects.toThrow(/needs an update to set the secret but Jira returned no id/);
    expect(client.updateWebhook).not.toHaveBeenCalled();
  });

  it("status is fine with no id when nothing differs", async () => {
    const { res } = await run([noId()], false);
    expect(res.plan.changed).toEqual([]);
    expect(res.applied).toBe(false);
  });
});

describe("runWebhookSync — progress callbacks", () => {
  function track(client: ReturnType<typeof fakeClient>) {
    const events: string[] = [];
    for (const m of ["createWebhook", "updateWebhook", "deleteWebhook"] as const) {
      const impl = client[m].getMockImplementation()!;
      client[m].mockImplementation(async (...a: unknown[]) => {
        events.push(`call:${m}`);
        return (impl as (...x: unknown[]) => Promise<never>)(...a);
      });
    }
    const opts = {
      onPlan: vi.fn((p: { action: string }) => events.push(`plan:${p.action}`)),
      onWrite: vi.fn((w: { op: string; id?: string }) => events.push(`wrote:${w.op}:${w.id}`)),
    };
    return { events, opts };
  }

  it("reports the plan before any write, then each write after it lands", async () => {
    const dup = ours({ self: "https://site/rest/webhooks/1.0/webhook/99" });
    const client = fakeClient([ours({ events: [] }), dup]);
    const { events, opts } = track(client);
    await runWebhookSync(jiraConfig(), { apply: true, ...opts }, { client: client as unknown as JiraClient });
    // The enabled+matching dup is kept (and updated, to set the secret); the
    // drifted 42 is the duplicate.
    expect(events).toEqual([
      "plan:update",
      "call:updateWebhook",
      "wrote:update:99",
      "call:deleteWebhook",
      "wrote:delete:42",
    ]);
  });

  it("a create reports the id from the `self` Jira returned", async () => {
    const client = fakeClient([]);
    const { opts } = track(client);
    await runWebhookSync(jiraConfig(), { apply: true, ...opts }, { client: client as unknown as JiraClient });
    expect(opts.onWrite).toHaveBeenCalledWith({ op: "create", name: NAME, id: "1" });
  });

  it("a write that fails part-way leaves the earlier writes reported", async () => {
    const dup = ours({ self: "https://site/rest/webhooks/1.0/webhook/99" });
    const client = fakeClient([ours({ events: [] }), ours({ events: [], self: dup.self })]);
    client.deleteWebhook.mockImplementation(async () => {
      throw new Error("boom");
    });
    const { events, opts } = track(client);
    await expect(
      runWebhookSync(jiraConfig(), { apply: true, ...opts }, { client: client as unknown as JiraClient }),
    ).rejects.toThrow("boom");
    expect(events).toEqual([
      "plan:update",
      "call:updateWebhook",
      "wrote:update:42",
      "call:deleteWebhook",
    ]);
  });
});

// The client the executor BUILDS (no injected `client`), with a stubbed fetch
// and a fake sleep, so a real retry loop runs without real waiting.
describe("runWebhookSync — rate limits", () => {
  const rateLimited = () => new Response("", { status: 429 }); // no Retry-After
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  function built(responses: Response[]) {
    const fetch = vi.fn(async () => responses.shift() ?? ok([]));
    const sleep = vi.fn(async () => {});
    const run = (apply: boolean) =>
      runWebhookSync(jiraConfig(), { apply }, { clientDeps: { fetch: fetch as unknown as typeof globalThis.fetch, sleep } });
    return { fetch, sleep, run };
  }

  it("waits out a 429 with no Retry-After (60s) instead of failing", async () => {
    const { sleep, run } = built([rateLimited(), ok([]), ok({ self: "https://site/rest/webhooks/1.0/webhook/1" }, 201)]);
    const res = await run(true);
    expect(sleep).toHaveBeenCalledWith(60_000);
    expect(res.plan.action).toBe("create");
    expect(res.applied).toBe(true);
  });

  it("still gives up once the waits would pass its own (larger) bound", async () => {
    expect(WEBHOOK_SYNC_MAX_RETRY_WAIT_MS).toBe(120_000);
    // Two 60s waits fit in 120s; a third would not.
    const { sleep, run } = built([rateLimited(), rateLimited(), rateLimited()]);
    await expect(run(false)).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});

describe("webhookCreds — which credential manages the webhook", () => {
  const scoped = () => ({ ...jiraConfig(), cloudId: "cid-123" });

  it("both admin vars ⇒ the admin credential, on the SITE url (no cloudId)", () => {
    const c = webhookCreds(scoped(), { email: "admin@acme.com", token: "admin-tok" });
    expect(c.source).toBe("admin");
    expect(c.creds).toEqual({ siteUrl: "https://site.atlassian.net", email: "admin@acme.com", apiToken: "admin-tok" });
    expect(c.creds.cloudId).toBeUndefined();
    expect(c.describe).toBe("admin credential admin@acme.com → https://site.atlassian.net");
  });

  it("neither ⇒ the runtime credential, unchanged (keeps cloudId)", () => {
    const c = webhookCreds(scoped(), {});
    expect(c.source).toBe("runtime");
    expect(c.creds).toEqual({
      siteUrl: "https://site.atlassian.net",
      cloudId: "cid-123",
      email: "bot@acme.com",
      apiToken: "scoped-tok",
    });
    expect(c.describe).toMatch(/runtime credential bot@acme\.com → the Jira API gateway \(cloudId cid-123\)/);
    expect(c.describe).toMatch(/only if that account is a Jira admin/);
  });

  it("neither, classic runtime token (no cloudId) ⇒ described as the site url", () => {
    expect(webhookCreds(jiraConfig(), {}).describe).toMatch(/→ https:\/\/site\.atlassian\.net/);
  });

  it.each([
    ["only the email", { email: "admin@acme.com" }, /JIRA_ADMIN_EMAIL is set but JIRA_ADMIN_TOKEN isn't/],
    ["only the token", { token: "admin-tok" }, /JIRA_ADMIN_TOKEN is set but JIRA_ADMIN_EMAIL isn't/],
    ["email + blank token", { email: "admin@acme.com", token: "   " }, /JIRA_ADMIN_TOKEN isn't/],
  ])("%s ⇒ refuses rather than silently using the runtime credential", (_l, admin, msg) => {
    expect(() => webhookCreds(jiraConfig(), admin)).toThrow(WebhookCredsError);
    expect(() => webhookCreds(jiraConfig(), admin)).toThrow(msg);
  });

  it("blank values on both count as unset ⇒ runtime", () => {
    expect(webhookCreds(jiraConfig(), { email: " ", token: "" }).source).toBe("runtime");
  });

  it("never puts the token in the description", () => {
    expect(webhookCreds(jiraConfig(), { email: "a@b.c", token: "SECRET-TOK" }).describe).not.toContain("SECRET-TOK");
    expect(webhookCreds(jiraConfig(), {}).describe).not.toContain("scoped-tok");
  });

  it("the built client actually calls Jira with the chosen credential", async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return new Response("[]", { status: 200 });
    });
    const clientDeps = { fetch: fetch as unknown as typeof globalThis.fetch };
    const basic = (e: string, t: string) => "Basic " + Buffer.from(`${e}:${t}`).toString("base64");

    const admin = webhookCreds(scoped(), { email: "admin@acme.com", token: "admin-tok" });
    await runWebhookSync(scoped(), { apply: false, creds: admin }, { clientDeps });
    expect(calls[0]).toEqual({
      url: "https://site.atlassian.net/rest/webhooks/1.0/webhook",
      auth: basic("admin@acme.com", "admin-tok"),
    });

    const runtime = webhookCreds(scoped(), {});
    await runWebhookSync(scoped(), { apply: false, creds: runtime }, { clientDeps });
    expect(calls[1]).toEqual({
      url: "https://api.atlassian.com/ex/jira/cid-123/rest/webhooks/1.0/webhook",
      auth: basic("bot@acme.com", "scoped-tok"),
    });
  });
});


describe("runWebhookSync — confirm", () => {
  it("is asked after the plan and before any write; no ⇒ nothing written", async () => {
    const client = fakeClient([ours({ events: [] })]);
    const order: string[] = [];
    const res = await runWebhookSync(
      jiraConfig(),
      {
        apply: true,
        onPlan: () => order.push("plan"),
        confirm: async () => (order.push("confirm"), false),
      },
      { client: client as unknown as JiraClient },
    );
    expect(order).toEqual(["plan", "confirm"]);
    expect(res).toMatchObject({ applied: false, declined: true });
    expect(client.createWebhook).not.toHaveBeenCalled();
    expect(client.updateWebhook).not.toHaveBeenCalled();
    expect(client.deleteWebhook).not.toHaveBeenCalled();
  });

  it("yes ⇒ the writes go ahead", async () => {
    const client = fakeClient([ours({ events: [] })]);
    const res = await runWebhookSync(
      jiraConfig(),
      { apply: true, confirm: async () => true },
      { client: client as unknown as JiraClient },
    );
    expect(res.applied).toBe(true);
    expect(client.updateWebhook).toHaveBeenCalledOnce();
  });

  it("isn't asked for status", async () => {
    const client = fakeClient([ours()]);
    const confirm = vi.fn(async () => true);
    await runWebhookSync(jiraConfig(), { apply: false, confirm }, { client: client as unknown as JiraClient });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("isn't asked when sync can't address the webhook — it refuses first", async () => {
    const client = fakeClient([ours({ self: undefined })]);
    const confirm = vi.fn(async () => true);
    await expect(
      runWebhookSync(jiraConfig(), { apply: true, confirm }, { client: client as unknown as JiraClient }),
    ).rejects.toThrow(/returned no id/);
    expect(confirm).not.toHaveBeenCalled();
  });
});
