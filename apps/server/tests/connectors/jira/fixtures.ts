// Jira admin-webhook deliveries, shaped like ones captured from a live Cloud
// site (#501) with every identifier replaced. A `comment_created` carries a
// REDUCED issue field set (no labels/components) and a plain-text comment body.

export const BOT = "acct-bot";
export const ALICE = "acct-alice";
export const MALLORY = "acct-mallory";

export function commentCreated(opts: { body: string; author?: string; key?: string } ): Record<string, unknown> {
  const key = opts.key ?? "KAN-1";
  const author = opts.author ?? ALICE;
  return {
    timestamp: 1_796_000_000_000,
    webhookEvent: "comment_created",
    comment: {
      self: `https://acme.atlassian.net/rest/api/2/issue/10001/comment/10100`,
      id: "10100",
      author: { accountId: author, displayName: "Alice Example", accountType: "atlassian" },
      body: opts.body,
      created: "2026-12-01T10:00:00.000+0000",
    },
    issue: {
      id: "10001",
      key,
      fields: {
        summary: "Login is slow",
        issuetype: { name: "Task" },
        project: { id: "10000", key: key.split("-")[0], name: "Kanban" },
        assignee: null,
        priority: null,
        status: { name: "To Do" },
      },
    },
    eventType: "primaryAction",
  };
}

export function issueUpdated(opts: {
  from: string;
  to: string;
  field?: string;
  user?: string;
}): Record<string, unknown> {
  return {
    timestamp: 1_796_000_000_000,
    webhookEvent: "jira:issue_updated",
    user: { accountId: opts.user ?? ALICE, displayName: "Alice Example" },
    issue: { id: "10001", key: "KAN-1", fields: { project: { key: "KAN" } } },
    changelog: { items: [{ field: opts.field ?? "labels", fromString: opts.from, toString: opts.to }] },
  };
}

export function issueCreated(user = ALICE): Record<string, unknown> {
  return {
    timestamp: 1_796_000_000_000,
    webhookEvent: "jira:issue_created",
    user: { accountId: user, displayName: "Alice Example" },
    issue: { id: "10001", key: "KAN-1", fields: { project: { key: "KAN" } } },
  };
}
