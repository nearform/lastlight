import { describe, it, expect } from "vitest";
import type { JiraWebhook } from "#src/engine/jira/client.js";
import {
  desiredWebhook,
  endpointKey,
  hasDrift,
  normaliseUrl,
  reconcileWebhooks,
  renderPlan,
  webhookId,
  type WebhookPlan,
  WEBHOOK_EVENTS,
} from "#src/engine/jira/webhook-reconcile.js";

const NAME = "ll-prod";
const URL = "https://ll.example.com/webhooks/jira";

function desired(projects: Record<string, unknown> = { KAN: {}, OPS: {} }) {
  return desiredWebhook({ name: NAME, url: URL, projects, secret: "s3cr3t" });
}

// A JiraWebhook as `listWebhooks()` returns it, defaulting to "matches desired".
function existing(over: Partial<JiraWebhook> = {}): JiraWebhook {
  return {
    name: NAME,
    url: URL,
    events: [...WEBHOOK_EVENTS],
    self: "https://site.atlassian.net/rest/webhooks/1.0/webhook/42",
    filters: { "issue-related-events-section": 'project in ("KAN", "OPS")' },
    ...over,
  };
}

const self = (id: string) => `https://site.atlassian.net/rest/webhooks/1.0/webhook/${id}`;

describe("desiredWebhook", () => {
  it("uses the configured name, scopes JQL to the mapped projects, carries the fixed events + secret", () => {
    const d = desired({ KAN: {}, OPS: {} });
    expect(d.name).toBe("ll-prod");
    expect(d.url).toBe(URL);
    expect(d.events).toEqual(["jira:issue_created", "jira:issue_updated", "comment_created"]);
    expect(d.jql).toBe('project in ("KAN", "OPS")');
    expect(d.secret).toBe("s3cr3t");
  });
});

describe("desiredWebhook — project keys are quoted", () => {
  it("so a key that's a JQL reserved word (GO) still makes valid JQL", () => {
    expect(desired({ GO: {}, KAN: {} }).jql).toBe('project in ("GO", "KAN")');
  });

  it("escapes a quote or backslash inside a key", () => {
    expect(desired({ 'A"B': {}, "C\\D": {} }).jql).toBe('project in ("A\\"B", "C\\\\D")');
  });
});

describe("desiredWebhook — project order", () => {
  it("sorts the project keys, so overlay order doesn't change the JQL", () => {
    expect(desired({ OPS: {}, KAN: {}, ABC: {} }).jql).toBe('project in ("ABC", "KAN", "OPS")');
  });

  it("reordering the overlay's projects is not drift", () => {
    const stored = existing(); // JQL 'project in ("KAN", "OPS")', as a sync would have written
    expect(reconcileWebhooks(desired({ OPS: {}, KAN: {} }), [stored]).changed).toEqual([]);
    expect(reconcileWebhooks(desired({ KAN: {}, OPS: {} }), [stored]).changed).toEqual([]);
  });
});

describe("normaliseUrl", () => {
  const canonical = "https://ll.example.com/webhooks/jira";

  it.each([
    ["identical", "https://ll.example.com/webhooks/jira"],
    ["trailing slash", "https://ll.example.com/webhooks/jira/"],
    ["several trailing slashes", "https://ll.example.com/webhooks/jira//"],
    ["host case", "https://LL.Example.COM/webhooks/jira"],
    ["scheme case", "HTTPS://ll.example.com/webhooks/jira"],
    ["explicit default port", "https://ll.example.com:443/webhooks/jira"],
    ["surrounding whitespace", "  https://ll.example.com/webhooks/jira  "],
    ["fragment", "https://ll.example.com/webhooks/jira#x"],
  ])("folds %s to the canonical form", (_label, url) => {
    expect(normaliseUrl(url)).toBe(canonical);
  });

  it("keeps http and https distinct", () => {
    expect(normaliseUrl("http://ll.example.com/webhooks/jira")).not.toBe(canonical);
  });

  it("keeps a non-default port", () => {
    expect(normaliseUrl("https://ll.example.com:8443/webhooks/jira")).toBe(
      "https://ll.example.com:8443/webhooks/jira",
    );
  });

  it("keeps path case and the query (servers may treat them as significant)", () => {
    expect(normaliseUrl("https://ll.example.com/Webhooks/Jira?x=1")).toBe(
      "https://ll.example.com/Webhooks/Jira?x=1",
    );
  });

  it("returns an unparseable url trimmed, so it only equals itself", () => {
    expect(normaliseUrl("  not a url ")).toBe("not a url");
  });
});

describe("endpointKey", () => {
  it("ignores the scheme, so an http near-miss shares the https key", () => {
    expect(endpointKey("http://ll.example.com/webhooks/jira/")).toBe(
      endpointKey("https://LL.example.com/webhooks/jira"),
    );
  });

  it("still separates different hosts and paths", () => {
    expect(endpointKey("https://a.example.com/webhooks/jira")).not.toBe(
      endpointKey("https://b.example.com/webhooks/jira"),
    );
    expect(endpointKey("https://a.example.com/webhooks/jira")).not.toBe(
      endpointKey("https://a.example.com/webhooks/github"),
    );
  });
});

describe("webhookId", () => {
  it("prefers the listed numeric `id`", () => {
    expect(webhookId({ id: 7, self: "https://site/rest/webhooks/1.0/webhook/42" })).toBe("7");
  });

  it("falls back to the trailing segment of `self` (all a create response has)", () => {
    expect(webhookId({ self: "https://site.atlassian.net/rest/webhooks/1.0/webhook/42" })).toBe("42");
    expect(webhookId({ self: "https://site/rest/webhooks/1.0/webhook/42/" })).toBe("42"); // trailing slash
  });

  it("is undefined with neither", () => {
    expect(webhookId({})).toBeUndefined();
  });

  it("treats id 0 as a real id, not a missing one", () => {
    expect(webhookId({ id: 0 })).toBe("0");
  });
});

describe("reconcileWebhooks", () => {
  const noReports = { unmanageable: [], nearMisses: [], sameNameElsewhere: [], disabled: false };

  it("creates when nothing is at our url", () => {
    expect(reconcileWebhooks(desired(), [])).toEqual({
      action: "create",
      changed: [],
      duplicates: [],
      ...noReports,
    });
  });

  it("an existing webhook that matches config is still an update — nothing changed, the secret is set", () => {
    const plan = reconcileWebhooks(desired(), [existing()]);
    expect(plan.action).toBe("update");
    expect(plan.id).toBe("42");
    expect(plan.name).toBe(NAME);
    expect(plan.changed).toEqual([]);
    expect(plan).toMatchObject({ duplicates: [], ...noReports });
  });

  it("finds ours by the normalised url, but an inexact url is drift that sync rewrites", () => {
    // Hono routes strictly: `…/jira/` 404s where `…/jira` doesn't, so adopting it
    // as "in sync" would leave every delivery failing behind a green status.
    const plan = reconcileWebhooks(desired(), [existing({ url: "https://LL.example.com/webhooks/jira/" })]);
    expect(plan.action).toBe("update");
    expect(plan.id).toBe("42");
    expect(plan.changed).toEqual(["url"]);
  });

  it("adopts a webhook at our url whatever it's called — a different name isn't drift", () => {
    const plan = reconcileWebhooks(desired(), [existing({ name: "Last Light (made by hand)" })]);
    expect(plan.changed).toEqual([]);
    expect(plan.id).toBe("42");
    expect(plan.name).toBe("Last Light (made by hand)");
  });

  it("carries the current name on an update too, so it isn't renamed back", () => {
    const plan = reconcileWebhooks(desired({ KAN: {}, OPS: {}, NEW: {} }), [
      existing({ name: "renamed by an admin" }),
    ]);
    expect(plan.action).toBe("update");
    expect(plan.name).toBe("renamed by an admin");
  });

  it("update on an events difference", () => {
    const plan = reconcileWebhooks(desired(), [existing({ events: ["comment_created"] })]);
    expect(plan.action).toBe("update");
    expect(plan.changed).toEqual(["events"]);
  });

  it("update on a JQL difference (added project)", () => {
    const plan = reconcileWebhooks(
      desired({ KAN: {}, OPS: {}, NEW: {} }),
      [existing()], // existing JQL still only KAN, OPS
    );
    expect(plan.action).toBe("update");
    expect(plan.changed).toEqual(["jql"]);
  });

  it("a repeated event can't stand in for a missing one", () => {
    const plan = reconcileWebhooks(desired(), [
      existing({ events: ["jira:issue_created", "jira:issue_created", "jira:issue_updated"] }),
    ]);
    expect(plan.action).toBe("update");
    expect(plan.changed).toEqual(["events"]);
  });

  it("host case, a default port and an IDN host in punycode aren't url drift", () => {
    expect(reconcileWebhooks(desired(), [existing({ url: "https://LL.Example.com:443/webhooks/jira" })]).changed).toEqual([]);
    const idn = desiredWebhook({ name: NAME, url: "https://bücher.example/webhooks/jira", projects: { KAN: {}, OPS: {} }, secret: "s3cr3t" });
    const stored = existing({ url: "https://xn--bcher-kva.example/webhooks/jira" });
    expect(reconcileWebhooks(idn, [stored]).changed).toEqual([]);
  });

  it('"Exclude body" set in the UI is drift — deliveries would be empty', () => {
    const plan = reconcileWebhooks(desired(), [existing({ excludeBody: true })]);
    expect(plan.action).toBe("update");
    expect(plan.changed).toEqual(["body"]);
    expect(reconcileWebhooks(desired(), [existing({ excludeBody: false })]).changed).toEqual([]);
  });

  it("events compare set-wise, not order-wise", () => {
    const plan = reconcileWebhooks(desired(), [
      existing({ events: ["comment_created", "jira:issue_updated", "jira:issue_created"] }),
    ]);
    expect(plan.changed).toEqual([]);
  });

  describe("an unsigned webhook (no secret)", () => {
    it("is drift — an update will set the secret", () => {
      const plan = reconcileWebhooks(desired(), [existing({ isSigned: false })]);
      expect(plan.action).toBe("update");
      expect(plan.changed).toEqual(["secret"]);
    });

    it("isSigned true or absent is not drift", () => {
      expect(reconcileWebhooks(desired(), [existing({ isSigned: true })]).changed).toEqual([]);
      expect(reconcileWebhooks(desired(), [existing({ isSigned: undefined })]).changed).toEqual([]);
    });

    it("isn't drift when we have no secret to set", () => {
      const noSecret = desiredWebhook({ name: NAME, url: URL, projects: { KAN: {}, OPS: {} } });
      expect(reconcileWebhooks(noSecret, [existing({ isSigned: false })]).changed).toEqual([]);
    });

    it("prefers a signed webhook over an unsigned one at our url", () => {
      const unsigned = existing({ self: self("7"), isSigned: false });
      const signed = existing({ self: self("8") });
      const plan = reconcileWebhooks(desired(), [unsigned, signed]);
      expect(plan.id).toBe("8");
      expect(plan.changed).toEqual([]);
      expect(plan.duplicates).toEqual([{ id: "7", name: NAME }]);
    });
  });

  describe("a webhook disabled in Jira (report-only)", () => {
    it("is reported, not treated as an update (sync won't re-enable it)", () => {
      const plan = reconcileWebhooks(desired(), [existing({ enabled: false })]);
      expect(plan.changed).toEqual([]);
      expect(plan.changed).toEqual([]);
      expect(plan.disabled).toBe(true);
    });

    it("an absent `enabled` is treated as enabled", () => {
      expect(reconcileWebhooks(desired(), [existing({ enabled: undefined })]).disabled).toBe(false);
    });

    it("still gets real drift fixed, and stays reported as disabled", () => {
      const plan = reconcileWebhooks(desired({ KAN: {}, OPS: {}, NEW: {} }), [existing({ enabled: false })]);
      expect(plan.action).toBe("update");
      expect(plan.changed).toEqual(["jql"]);
      expect(plan.disabled).toBe(true);
    });

    it("keeps the enabled one over a disabled one, both matching", () => {
      const off = existing({ self: self("7"), enabled: false });
      const on = existing({ self: self("8") });
      const plan = reconcileWebhooks(desired(), [off, on]);
      expect(plan.id).toBe("8");
      expect(plan.disabled).toBe(false);
      expect(plan.duplicates).toEqual([{ id: "7", name: NAME }]);
    });

    it("keeps a working (enabled) one even when only the disabled one matches config", () => {
      const offButMatching = existing({ self: self("7"), enabled: false });
      const onButDrifted = existing({ self: self("8"), events: ["comment_created"] });
      const plan = reconcileWebhooks(desired(), [offButMatching, onButDrifted]);
      // Update the working one; delete the disabled one — never the reverse.
      expect(plan.id).toBe("8");
      expect(plan.action).toBe("update");
      expect(plan.disabled).toBe(false);
      expect(plan.duplicates).toEqual([{ id: "7", name: NAME }]);
    });
  });

  describe("several webhooks at our url (all ours)", () => {
    it("keeps one and deletes the rest", () => {
      const plan = reconcileWebhooks(desired(), [existing(), existing({ self: self("99") })]);
      expect(plan.changed).toEqual([]);
      expect(plan.id).toBe("42");
      expect(plan.duplicates).toEqual([{ id: "99", name: NAME }]);
    });

    it("keeps the one already matching config, even when it isn't first", () => {
      const stale = existing({ self: self("7"), events: ["comment_created"] });
      const good = existing({ self: self("8") });
      const plan = reconcileWebhooks(desired(), [stale, good]);
      // Delete the stale one rather than rewrite it and delete the good one.
      expect(plan.changed).toEqual([]);
      expect(plan.id).toBe("8");
      expect(plan.duplicates).toEqual([{ id: "7", name: NAME }]);
    });

    it("falls back to the first when none matches, and updates it", () => {
      const a = existing({ self: self("7"), events: ["comment_created"] });
      const b = existing({ self: self("8"), events: [] });
      const plan = reconcileWebhooks(desired(), [a, b]);
      expect(plan.action).toBe("update");
      expect(plan.id).toBe("7");
      expect(plan.duplicates).toEqual([{ id: "8", name: NAME }]);
    });

    it("a webhook with an `id` but no `self` is still manageable", () => {
      const plan = reconcileWebhooks(desired(), [existing({ self: undefined, id: 42 }), existing({ self: undefined, id: 99 })]);
      expect(plan.id).toBe("42");
      expect(plan.duplicates).toEqual([{ id: "99", name: NAME }]);
      expect(plan.unmanageable).toEqual([]);
    });

    it("reports one with no `self` (no id) instead of silently dropping it", () => {
      const plan = reconcileWebhooks(desired(), [existing(), existing({ name: "ghost", self: undefined })]);
      expect(plan.id).toBe("42");
      expect(plan.duplicates).toEqual([]);
      expect(plan.unmanageable).toEqual([{ name: "ghost", url: URL }]);
    });
  });

  describe("never acts on a webhook at another url", () => {
    it("ignores other deployments' and other tools' webhooks", () => {
      const plan = reconcileWebhooks(desired(), [
        existing({ name: "ll-staging", url: "https://staging.example.com/webhooks/jira", self: self("7") }),
        existing({ name: "someone-elses-hook", url: "https://other.example.com/hook", self: self("8") }),
      ]);
      expect(plan.action).toBe("create");
      expect(plan.duplicates).toEqual([]);
      expect(plan).toMatchObject(noReports);
    });

    it("reports — but doesn't touch — a same-named webhook at another url", () => {
      const prev = existing({ url: "https://old-host.example.com/webhooks/jira", self: self("5") });
      const plan = reconcileWebhooks(desired(), [prev]);
      // A host move, or another deployment that picked the same name: we can't
      // tell, so we create ours and leave that one for a human.
      expect(plan.action).toBe("create");
      expect(plan.duplicates).toEqual([]);
      expect(plan.sameNameElsewhere).toEqual([{ name: NAME, url: "https://old-host.example.com/webhooks/jira" }]);
    });

    it("reports — but doesn't adopt — our endpoint under a different scheme", () => {
      const httpOne = existing({ name: "made by hand", url: "http://ll.example.com/webhooks/jira/", self: self("6") });
      const plan = reconcileWebhooks(desired(), [httpOne]);
      expect(plan.action).toBe("create");
      expect(plan.duplicates).toEqual([]);
      expect(plan.nearMisses).toEqual([{ name: "made by hand", url: "http://ll.example.com/webhooks/jira/" }]);
      expect(plan.sameNameElsewhere).toEqual([]); // reported once, as the more specific case
    });
  });
});

function plan(over: Partial<WebhookPlan> = {}): WebhookPlan {
  return {
    action: "update",
    id: "42",
    name: NAME,
    changed: [],
    duplicates: [],
    unmanageable: [],
    nearMisses: [],
    sameNameElsewhere: [],
    disabled: false,
    ...over,
  };
}


describe("renderPlan", () => {
  const d = desired();

  it("create shows everything the new webhook gets, under the configured name", () => {
    expect(renderPlan(plan({ action: "create", id: undefined, name: undefined }), d, "status")).toEqual([
      `create  ${NAME}`,
      `        url    ${URL}`,
      "        events jira:issue_created, jira:issue_updated, comment_created",
      '        jql    project in ("KAN", "OPS")',
      "        secret from JIRA_WEBHOOK_SECRET",
    ]);
  });

  it("update names the webhook by its CURRENT name and shows only what changed", () => {
    const lines = renderPlan(plan({ action: "update", name: "renamed-in-ui", changed: ["jql"] }), d, "status");
    expect(lines).toEqual(["update  renamed-in-ui  (changed: jql)", '        jql    → project in ("KAN", "OPS")']);
  });

  it("an inexact url shows what it's rewritten to", () => {
    expect(renderPlan(plan({ action: "update", changed: ["url"] }), d, "status")).toEqual([
      `update  ${NAME}  (changed: url)`,
      `        url    → ${URL}`,
    ]);
  });

  it("an excluded body says it'll be included", () => {
    expect(renderPlan(plan({ action: "update", changed: ["body"] }), d, "status")[1]).toMatch(/^ {8}body {3}→ included/);
  });

  it("update lists events and secret when those changed", () => {
    const lines = renderPlan(plan({ action: "update", changed: ["events", "secret"] }), d, "status");
    expect(lines[0]).toBe(`update  ${NAME}  (changed: events, secret)`);
    expect(lines[1]).toMatch(/^ {8}events → jira:issue_created/);
    expect(lines[2]).toMatch(/^ {8}secret → set from JIRA_WEBHOOK_SECRET/);
    expect(lines.join("\n")).not.toMatch(/jql/);
  });

  it("status: nothing visible differs says up to date", () => {
    expect(renderPlan(plan(), d, "status")).toEqual([`ok      ${NAME}  (up to date)`]);
  });

  describe("sync mode always shows the secret being set", () => {
    it("when nothing else differs", () => {
      expect(renderPlan(plan(), d, "sync")).toEqual([
        `update  ${NAME}  (nothing else differs)`,
        "        secret → set from JIRA_WEBHOOK_SECRET (Jira can't show the current one, so sync always sets it)",
      ]);
    });

    it("after the fields that do differ", () => {
      const lines = renderPlan(plan({ changed: ["jql"] }), d, "sync");
      expect(lines).toEqual([
        `update  ${NAME}  (changed: jql)`,
        '        jql    → project in ("KAN", "OPS")',
        "        secret → set from JIRA_WEBHOOK_SECRET (Jira can't show the current one, so sync always sets it)",
      ]);
    });

    it("once, as the fix, when the webhook had no secret", () => {
      const lines = renderPlan(plan({ changed: ["secret"] }), d, "sync");
      expect(lines.filter((l) => l.includes("secret →"))).toEqual([
        "        secret → set from JIRA_WEBHOOK_SECRET (it had none, so deliveries were unsigned)",
      ]);
    });

    it("not at all when there's no secret to set", () => {
      const noSecret = desiredWebhook({ name: NAME, url: URL, projects: { KAN: {}, OPS: {} } });
      expect(renderPlan(plan(), noSecret, "sync")).toEqual([`ok      ${NAME}  (up to date)`]);
    });
  });

  it("disabled adds a note that sync won't re-enable it", () => {
    const lines = renderPlan(plan({ disabled: true }), d, "status");
    expect(lines[1]).toMatch(/^note {4}".*" is DISABLED in Jira .*sync won't re-enable it\.$/);
  });

  it("each duplicate and each report-only webhook gets its own line, never silently dropped", () => {
    const lines = renderPlan(
      plan({
        duplicates: [{ id: "7", name: "a" }, { id: "8", name: "b" }],
        unmanageable: [{ name: "c", url: URL }],
        nearMisses: [{ name: "e", url: "http://ll.example.com/webhooks/jira" }],
        sameNameElsewhere: [{ name: NAME, url: "https://old.example.com/webhooks/jira" }],
      }),
      d,
      "status",
    );
    expect(lines).toHaveLength(6);
    expect(lines[1]).toBe("delete  duplicate a at this url (id 7)");
    expect(lines[2]).toBe("delete  duplicate b at this url (id 8)");
    expect(lines[3]).toMatch(/^note {4}"c" is at this url but Jira gave no id/);
    expect(lines[4]).toMatch(/^note {4}"e" points at http:\/\/ll\.example\.com\/webhooks\/jira — same endpoint, different scheme/);
    expect(lines[5]).toMatch(/^note {4}"ll-prod" at https:\/\/old\.example\.com\/webhooks\/jira has the configured name but another url/);
    // It may be another tool's webhook: never an unconditional "delete it".
    expect(lines[5]).toMatch(/if it belongs to another tool, ignore this$/);
  });
});

describe("hasDrift — what status counts", () => {
  it("setting the secret alone is not drift", () => {
    expect(hasDrift(plan())).toBe(false);
  });

  it.each([
    ["a webhook to create", plan({ action: "create", id: undefined })],
    ["a visible difference", plan({ changed: ["jql"] })],
    ["no secret at all", plan({ changed: ["secret"] })],
    ["a duplicate", plan({ duplicates: [{ id: "7", name: NAME }] })],
    ["a disabled webhook", plan({ disabled: true })],
    // Ours to worry about though not to manage: it delivers every event again.
    ["a webhook at our url Jira gives no id for", plan({ unmanageable: [{ name: "ghost", url: URL }] })],
  ])("%s is drift", (_l, p) => {
    expect(hasDrift(p)).toBe(true);
  });
});
