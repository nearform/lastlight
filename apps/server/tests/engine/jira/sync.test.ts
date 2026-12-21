/** The ticket follows its build (#501 plan §8): statuses, links, and a closed PR's note. */
import { describe, expect, it, vi } from "vitest";
import { JiraSync, ticketOfPullRequest, type PullRequestEvent } from "#src/engine/jira/sync.js";
import type { JiraClient } from "#src/engine/jira/client.js";
import { adfToMarkdown } from "#src/engine/jira/adf.js";
import type { WorkflowRun } from "#src/state/workflow-run-store.js";

const SITE = "acme.atlassian.net";
const BOT = "last-light[bot]";

/** A ticket in `status`, whose workflow offers `moves` (target statuses) from there. */
function fakeJira(status: string, moves: string[]) {
  const calls: string[] = [];
  const client = {
    getIssue: vi.fn(async () => ({ status })),
    getTransitions: vi.fn(async () => moves.map((to, i) => ({ id: String(31 + i), name: `go ${to}`, toStatus: to }))),
    transition: vi.fn(async (key: string, id: string) => {
      calls.push(`transition ${key} ${id}`);
    }),
    addRemoteLink: vi.fn(async (key: string, link: { globalId: string; url: string; title: string }) => {
      calls.push(`link ${key} ${link.globalId} ${link.url} "${link.title}"`);
    }),
    addComment: vi.fn(async (key: string, body: unknown, opts?: { parentId?: string }) => {
      calls.push(`comment ${key}${opts?.parentId ? ` in ${opts.parentId}` : ""}: ${adfToMarkdown(body as never)}`);
      return "10900";
    }),
  };
  return { client, calls };
}

function sync(client: object, latestBuild: Partial<WorkflowRun> | null = null) {
  const db = { runs: { latestForTrigger: vi.fn(async () => latestBuild) } };
  return new JiraSync({
    client: client as unknown as JiraClient,
    site: SITE,
    transitions: { started: "In Progress", prOpened: "In Review", merged: "Done" },
    db: db as never,
    publicUrl: "https://ll.example",
    botLogin: BOT,
  });
}

const run = (over: Partial<WorkflowRun> = {}) =>
  ({ id: "run-1", workflowName: "build", triggerId: `jira:${SITE}:KAN-7`, ...over }) as WorkflowRun;

const pr = (action: string, over: Partial<NonNullable<PullRequestEvent["pull_request"]>> = {}): PullRequestEvent => ({
  action,
  repository: { full_name: "acme/widget" },
  pull_request: {
    number: 42,
    title: "Single sign-on",
    body: "Jira: [KAN-7](https://acme.atlassian.net/browse/KAN-7)\n\n<!-- lastlight:jira KAN-7 -->",
    html_url: "https://github.com/acme/widget/pull/42",
    user: { login: BOT },
    head: { ref: "lastlight/jira-kan-7", repo: { full_name: "acme/widget" } },
    ...over,
  },
});

describe("ticketOfPullRequest", () => {
  it("reads the marker, else the jira- branch, else nothing", () => {
    expect(ticketOfPullRequest(pr("opened").pull_request)).toBe("KAN-7");
    expect(ticketOfPullRequest(pr("opened", { body: "no marker" }).pull_request)).toBe("KAN-7");
    expect(ticketOfPullRequest(pr("opened", { body: "", head: { ref: "lastlight/42-sso", repo: { full_name: "acme/widget" } } }).pull_request)).toBeUndefined();
    expect(ticketOfPullRequest(pr("opened", { body: null, head: { ref: "feature/x", repo: { full_name: "acme/widget" } } }).pull_request)).toBeUndefined();
  });
});

describe("JiraSync.moveTo", () => {
  it("takes the transition straight to the named status, names compared without case", async () => {
    const { client, calls } = fakeJira("To Do", ["In Progress", "Done"]);
    await sync(client).moveTo("KAN-7", "in progress");
    expect(calls).toEqual(["transition KAN-7 31"]);
  });

  it("does nothing when no status is configured, or the ticket is already there", async () => {
    const { client, calls } = fakeJira("In Progress", ["Done"]);
    await sync(client).moveTo("KAN-7", undefined);
    await sync(client).moveTo("KAN-7", "In Progress");
    expect(calls).toEqual([]);
    expect(client.getTransitions).not.toHaveBeenCalled();
  });

  it("leaves the ticket where it is when its workflow offers no move to that status", async () => {
    const { client, calls } = fakeJira("To Do", ["In Progress"]);
    await sync(client).moveTo("KAN-7", "In Review");
    expect(calls).toEqual([]);
  });

  it("never throws: a refused transition is logged and skipped", async () => {
    const { client } = fakeJira("To Do", ["In Progress"]);
    client.transition.mockRejectedValueOnce(new Error("Jira 400: a field is required"));
    await expect(sync(client).moveTo("KAN-7", "In Progress")).resolves.toBeUndefined();
  });
});

describe("JiraSync.onRunStart", () => {
  it("links a build's run on its ticket and moves the ticket to started", async () => {
    const { client, calls } = fakeJira("To Do", ["In Progress"]);
    await sync(client).onRunStart(run());
    expect(calls).toEqual([
      'link KAN-7 lastlight-run:run-1 https://ll.example/admin/?run=run-1&tab=runs&wf=build "Last Light build run"',
      "transition KAN-7 31",
    ]);
  });

  it.each([["In Review"], ["done"]])(
    "never takes a ticket back to started from a PR status (%s): a late start step can't undo the PR's move",
    async (status) => {
      const { client, calls } = fakeJira(status, ["In Progress", "To Do"]);
      await sync(client).onRunStart(run());
      // The run link is still added; the status isn't touched.
      expect(calls.filter((c) => c.startsWith("transition"))).toEqual([]);
      expect(client.getTransitions).not.toHaveBeenCalled();
    },
  );

  it("leaves every other run alone: another workflow, a GitHub issue, another site", async () => {
    const { client, calls } = fakeJira("To Do", ["In Progress"]);
    const s = sync(client);
    await s.onRunStart(run({ workflowName: "explore" }));
    await s.onRunStart(run({ triggerId: "acme/widget#7" }));
    await s.onRunStart(run({ triggerId: "jira:other.atlassian.net:KAN-7" }));
    expect(calls).toEqual([]);
  });
});

describe("JiraSync.onPullRequest", () => {
  it("opened: links the PR on the ticket and moves it to prOpened", async () => {
    const { client, calls } = fakeJira("In Progress", ["In Review"]);
    await sync(client).onPullRequest(pr("opened"));
    expect(calls).toEqual([
      'link KAN-7 lastlight-pr:acme/widget#42 https://github.com/acme/widget/pull/42 "PR #42: Single sign-on"',
      "transition KAN-7 31",
    ]);
  });

  it("merged: moves the ticket to merged, and says nothing", async () => {
    const { client, calls } = fakeJira("In Review", ["Done"]);
    await sync(client).onPullRequest(pr("closed", { merged: true }));
    expect(calls).toEqual(["transition KAN-7 31"]);
  });

  it("closed without merging: one comment in the build's thread, no transition", async () => {
    const { client, calls } = fakeJira("In Review", ["To Do"]);
    await sync(client, { id: "run-1", context: { jira: { threadRootId: "10500" } } } as never).onPullRequest(
      pr("closed", { merged: false }),
    );
    expect(calls).toEqual(["comment KAN-7 in 10500: [PR #42](https://github.com/acme/widget/pull/42) was closed without merging."]);
  });

  it.each([
    ["someone else's PR", { user: { login: "mallory" } }],
    ["a fork PR", { head: { ref: "lastlight/jira-kan-7", repo: { full_name: "mallory/widget" } } }],
    ["a PR whose fork is gone", { head: { ref: "lastlight/jira-kan-7", repo: null } }],
    ["another bot's PR", { user: { login: "dependabot[bot]" } }],
  ] as const)("does nothing for %s, though it carries the marker and the jira- branch", async (_name, over) => {
    const { client, calls } = fakeJira("In Progress", ["In Review", "Done"]);
    const s = sync(client, { id: "run-1", context: { jira: { threadRootId: "10500" } } } as never);
    await s.onPullRequest(pr("opened", over));
    await s.onPullRequest(pr("closed", { ...over, merged: true }));
    await s.onPullRequest(pr("closed", { ...over, merged: false }));
    expect(calls).toEqual([]);
    expect(client.getIssue).not.toHaveBeenCalled();
  });

  it("does nothing for a PR with no ticket", async () => {
    const { client, calls } = fakeJira("To Do", ["In Progress"]);
    await sync(client).onPullRequest(pr("opened", { body: "", head: { ref: "lastlight/42-sso", repo: { full_name: "acme/widget" } } }));
    expect(calls).toEqual([]);
  });
});

describe("JiraSync: a ticket's steps run in order (#611 review)", () => {
  /** A ticket whose status really changes, on a board where each status offers these moves. */
  function liveTicket(slowFirstRead: boolean) {
    const moves: Record<string, string[]> = {
      "To Do": ["In Progress", "In Review"],
      "In Progress": ["In Review"],
      "In Review": ["In Progress", "Done"],
    };
    let status = "To Do";
    const history: string[] = [];
    let reads = 0;
    const client = {
      getIssue: vi.fn(async () => {
        const seen = status;
        // The run-start step's read is slow: by the time it returns, the PR step has run.
        if (slowFirstRead && reads++ === 0) await new Promise((r) => setTimeout(r, 50));
        return { status: seen };
      }),
      getTransitions: vi.fn(async () => (moves[status] ?? []).map((to, i) => ({ id: `${to}#${i}`, name: to, toStatus: to }))),
      transition: vi.fn(async (_key: string, id: string) => {
        status = id.split("#")[0]!;
        history.push(status);
      }),
      addRemoteLink: vi.fn(async () => {}),
      addComment: vi.fn(async () => "1"),
    };
    return { client, history, status: () => status };
  }

  it("a run start and a PR opened at once: the start finishes first, and the ticket ends In Review", async () => {
    const t = liveTicket(true);
    const s = sync(t.client);
    await Promise.all([s.onRunStart(run()), s.onPullRequest(pr("opened"))]);
    expect(t.history).toEqual(["In Progress", "In Review"]);
    expect(t.status()).toBe("In Review");
  });

  it("steps for different tickets don't wait for each other", async () => {
    const t = liveTicket(true);
    const s = sync(t.client);
    const order: string[] = [];
    await Promise.all([
      s.onRunStart(run()).then(() => order.push("KAN-7 start")),
      s.onPullRequest(pr("opened", { body: "<!-- lastlight:jira KAN-9 -->", head: { ref: "x", repo: { full_name: "acme/widget" } } })).then(() =>
        order.push("KAN-9 PR"),
      ),
    ]);
    // KAN-7's start is the slow one; KAN-9's PR doesn't queue behind it.
    expect(order).toEqual(["KAN-9 PR", "KAN-7 start"]);
  });
});
