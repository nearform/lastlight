/** A port's helpers for a run started from a Jira ticket (#501, 2b): its GitHub access, and posting on the ticket. */
import { describe, expect, it, vi } from "vitest";
import {
  githubAccess,
  isJiraRun,
  jiraEffects,
  JIRA_POST_EFFECT,
  JIRA_TICKET_ACTIONS_EFFECT,
  type JiraPostResult,
  type JiraTicketActionsResult,
} from "#src/workflows/durable/lib/jira.js";
import type { JiraClient } from "#src/engine/jira/client.js";
import { markdownToAdf, restrictMentions, type AdfDoc, type AdfNode } from "#src/engine/jira/adf.js";
import { jiraThreadRootOf } from "#src/notify/run-subject.js";
import { makeTestDb } from "../../helpers/state-db.js";

describe("githubAccess", () => {
  it("is read-only on a Jira run, and what the step asks for anywhere else", () => {
    expect(githubAccess({ vars: { triggerId: "jira:acme.atlassian.net:KAN-7" } }, "issues-write")).toBe("read");
    expect(githubAccess({ vars: { triggerId: "acme/widgets#12" } }, "issues-write")).toBe("issues-write");
    expect(githubAccess({ vars: { triggerId: "slack:T1:C1:1.2" } }, "issues-write")).toBe("issues-write");
    expect(githubAccess({ vars: {} }, "repo-write")).toBe("repo-write");
    expect(isJiraRun({ triggerId: "jira:acme.atlassian.net:KAN-7" })).toBe(true);
  });
});

describe(`the ${JIRA_POST_EFFECT} effect`, () => {
  /** A ticket's comments as a client sees them: what's already there, and what the effect posts. */
  const RUN_STARTED = "2026-12-17T10:00:00.000Z";
  const DURING_RUN = "2026-12-17T10:05:00.000Z";

  function ticket(seed: Array<{ id: string; author: string; markdown: string; parentId?: string; created?: string }> = []) {
    const comments = seed.map((c) => ({
      id: c.id,
      authorAccountId: c.author,
      body: markdownToAdf(c.markdown),
      created: c.created ?? DURING_RUN,
      ...(c.parentId ? { parentId: c.parentId } : {}),
    }));
    let next = 10200;
    const client = {
      getRecentComments: vi.fn(async () => [...comments]),
      myself: vi.fn(async () => ({ accountId: "acct-bot" })),
      addComment: vi.fn(async (_key: string, body: unknown) => {
        const id = String(next++);
        comments.push({ id, authorAccountId: "acct-bot", body: body as never, created: DURING_RUN });
        return id;
      }),
    };
    return { client, comments };
  }

  async function setup(client: Partial<JiraClient> | null) {
    const db = await makeTestDb();
    await db.runs.createRun({
      id: "run-1",
      workflowName: "explore",
      triggerId: "jira:acme.atlassian.net:KAN-7",
      currentPhase: "publish",
      phaseHistory: [],
      status: "running",
      context: {},
      startedAt: RUN_STARTED,
    } as never);
    const effect = jiraEffects({ client: client as JiraClient | null, db })[JIRA_POST_EFFECT]!;
    const call = (markdown: string) =>
      effect({ runId: "run-1", step: "publish:post-spec", args: { markdown }, input: { vars: {}, options: {} } as never, signal: new AbortController().signal }) as unknown as Promise<JiraPostResult>;
    return { db, call };
  }

  it("posts top-level on the run's ticket and links to the comment, after one read and no account lookup", async () => {
    const { client } = ticket([{ id: "9", author: "acct-alice", markdown: "Something else" }]);
    const { call } = await setup(client);
    expect(await call("# Spec")).toEqual({
      ok: true,
      commentId: "10200",
      url: "https://acme.atlassian.net/browse/KAN-7?focusedCommentId=10200",
    });
    expect(client.addComment).toHaveBeenCalledWith("KAN-7", markdownToAdf("# Spec"));
    expect(client.getRecentComments).toHaveBeenCalledTimes(1);
    expect(client.myself).not.toHaveBeenCalled();
  });

  it("adopts the bot's own top-level comment with the same text: a retry after a crash that landed the post", async () => {
    const { client } = ticket([{ id: "10150", author: "acct-bot", markdown: "# Spec" }]);
    const { call } = await setup(client);
    expect(await call("# Spec")).toMatchObject({ ok: true, commentId: "10150" });
    expect(client.addComment).not.toHaveBeenCalled();
  });

  it("adopts a landed comment with mentions, though Jira stores them differently from what was sent (#639)", async () => {
    const markdown = "Comment `[~accountid:acct-bot] build` to start. cc [~accountid:acct-ceo]";
    // As Jira keeps it: the bot's own mention with its name filled in, anyone else's as the token in text.
    const named = (n: AdfNode): AdfNode =>
      n.type === "mention" ? { ...n, attrs: { ...n.attrs, text: "@LastLight Test", accessLevel: "" } } : n.content ? { ...n, content: n.content.map(named) } : n;
    const sent = restrictMentions(markdownToAdf(markdown), new Set(["acct-bot"]));
    const stored: AdfDoc = { ...sent, content: sent.content.map(named) };
    const { client, comments } = ticket();
    comments.push({ id: "10160", authorAccountId: "acct-bot", body: stored as never, created: DURING_RUN });
    const { call } = await setup(client);
    expect(await call(markdown)).toMatchObject({ ok: true, commentId: "10160" });
    expect(client.addComment).not.toHaveBeenCalled();
  });

  it("doesn't adopt an earlier exploration's identical spec: only what this run posted since it started", async () => {
    const { client } = ticket([{ id: "10050", author: "acct-bot", markdown: "# Spec", created: "2026-12-16T15:00:00.000Z" }]);
    const { call } = await setup(client);
    expect(await call("# Spec")).toMatchObject({ ok: true, commentId: "10200" });
    expect(client.addComment).toHaveBeenCalledTimes(1);
  });

  it("doesn't adopt the same text from someone else, or a reply in a thread", async () => {
    const { client } = ticket([
      { id: "10150", author: "acct-alice", markdown: "# Spec" },
      { id: "10151", author: "acct-bot", markdown: "# Spec", parentId: "10100" },
    ]);
    const { call } = await setup(client);
    expect(await call("# Spec")).toMatchObject({ ok: true, commentId: "10200" });
    expect(client.addComment).toHaveBeenCalledTimes(1);
  });

  it("counts a post that errored but landed as posted", async () => {
    const { client, comments } = ticket();
    client.addComment.mockImplementationOnce(async (_key: string, body: unknown) => {
      comments.push({ id: "10300", authorAccountId: "acct-bot", body: body as never, created: DURING_RUN });
      throw new Error("socket hang up");
    });
    const { call } = await setup(client);
    expect(await call("# Spec")).toMatchObject({ ok: true, commentId: "10300" });
  });

  it("still posts when it can't read the ticket first", async () => {
    const { client } = ticket();
    client.getRecentComments.mockRejectedValueOnce(new Error("Jira 503"));
    const { call } = await setup(client);
    expect(await call("# Spec")).toMatchObject({ ok: true, commentId: "10200" });
  });

  it("answers a failure rather than throwing: Jira refusing, no client, or nothing to post", async () => {
    const refusing = ticket();
    refusing.client.addComment.mockRejectedValue(new Error("Jira 500"));
    const refused = await setup(refusing.client);
    expect(await refused.call("# Spec")).toEqual({ ok: false, error: "Jira 500" });
    const noClient = await setup(null);
    expect(await noClient.call("# Spec")).toMatchObject({ ok: false });
    const empty = await setup(ticket().client);
    expect(await empty.call("  ")).toEqual({ ok: false, error: "nothing to post" });
  });
});

describe(`the ${JIRA_TICKET_ACTIONS_EFFECT} effect (#501 phase 4)`, () => {
  const RUN_STARTED = "2026-12-22T10:00:00.000Z";
  const DURING_RUN = "2026-12-22T10:05:00.000Z";

  /** A ticket's comments and labels as a client sees them. */
  function ticket(seed: Array<{ id: string; author: string; markdown: string; parentId?: string }> = []) {
    const comments = seed.map((c) => ({
      id: c.id,
      authorAccountId: c.author,
      body: markdownToAdf(c.markdown),
      created: DURING_RUN,
      ...(c.parentId ? { parentId: c.parentId } : {}),
    }));
    let next = 10400;
    const client = {
      getRecentComments: vi.fn(async () => [...comments]),
      myself: vi.fn(async () => ({ accountId: "acct-bot" })),
      editLabels: vi.fn(async () => {}),
      addComment: vi.fn(async (_key: string, body: unknown, opts?: { parentId?: string }) => {
        const id = String(next++);
        comments.push({ id, authorAccountId: "acct-bot", body: body as never, created: DURING_RUN, ...(opts?.parentId ? { parentId: opts.parentId } : {}) });
        return id;
      }),
    };
    return { client, comments };
  }

  async function setup(client: Partial<JiraClient> | null, threadRootId?: string) {
    const db = await makeTestDb();
    await db.runs.createRun({
      id: "run-t",
      workflowName: "issue-triage",
      triggerId: "jira:acme.atlassian.net:KAN-7",
      currentPhase: "triage",
      phaseHistory: [],
      status: "running",
      context: {},
      startedAt: RUN_STARTED,
    } as never);
    const effect = jiraEffects({ client: client as JiraClient | null, db })[JIRA_TICKET_ACTIONS_EFFECT]!;
    const vars = { triggerId: "jira:acme.atlassian.net:KAN-7", jira: { key: "KAN-7", ...(threadRootId ? { threadRootId } : {}) } };
    const apply = (args: Record<string, unknown>) =>
      effect({ runId: "run-t", step: "apply", args: args as never, input: { vars, options: {} } as never, signal: new AbortController().signal }) as unknown as Promise<JiraTicketActionsResult>;
    return Object.assign(apply, { db });
  }

  it("applies the state labels in one edit and posts the comment top-level, refusing any other label", async () => {
    const { client } = ticket();
    const apply = await setup(client);
    const result = await apply({
      addLabels: ["needs-info", "bug", "lastlight"],
      removeLabels: ["needs-triage", "lastlight"],
      comment: "Needs repro steps.",
    });
    expect(result).toEqual({ ok: true, applied: ["+needs-info", "-needs-triage", "comment"], refused: ["+bug", "+lastlight", "-lastlight"] });
    expect(client.editLabels).toHaveBeenCalledWith("KAN-7", { add: ["needs-info"], remove: ["needs-triage"] });
    expect(client.addComment).toHaveBeenCalledWith("KAN-7", markdownToAdf("Needs repro steps."));
  });

  it("replies in the thread of the mention that started the run", async () => {
    const { client } = ticket();
    const apply = await setup(client, "10050");
    await apply({ addLabels: ["ready-for-agent"], comment: "Ready." });
    expect(client.addComment).toHaveBeenCalledWith("KAN-7", markdownToAdf("Ready."), { parentId: "10050" });
    // Its thread is the mention's, already on the run: nothing to save.
    expect((await apply.db.runs.getRun("run-t"))?.scratch?.notifier).toBeUndefined();
  });

  it("saves a top-level comment as the run's thread root, so a reply there answers it", async () => {
    const { client } = ticket();
    const apply = await setup(client);
    await apply({ addLabels: ["needs-info"], comment: "Which format?" });
    const run = await apply.db.runs.getRun("run-t");
    expect(jiraThreadRootOf(run!)).toBe("10400");
  });

  it("adopts the comment a crashed attempt already landed in that thread, rather than posting it twice", async () => {
    const { client } = ticket([{ id: "10060", author: "acct-bot", markdown: "Ready.", parentId: "10050" }]);
    const apply = await setup(client, "10050");
    expect(await apply({ addLabels: ["ready-for-agent"], comment: "Ready." })).toEqual({ ok: true, applied: ["+ready-for-agent", "comment"] });
    expect(client.addComment).not.toHaveBeenCalled();
  });

  it("adopts a comment that fell back to top-level when Jira refused its thread, rather than posting it twice", async () => {
    // A crashed attempt: Jira refused the threaded post, the client posted it top-level, and nothing was recorded.
    const { client } = ticket([{ id: "10061", author: "acct-bot", markdown: "Ready." }]);
    const apply = await setup(client, "10050");
    expect(await apply({ addLabels: ["ready-for-agent"], comment: "Ready." })).toEqual({ ok: true, applied: ["+ready-for-agent", "comment"] });
    expect(client.addComment).not.toHaveBeenCalled();
  });

  it("doesn't take a copy in another thread for a top-level post", async () => {
    const { client } = ticket([{ id: "10062", author: "acct-bot", markdown: "Which format?", parentId: "10050" }]);
    const apply = await setup(client);
    await apply({ addLabels: ["needs-info"], comment: "Which format?" });
    expect(client.addComment).toHaveBeenCalledTimes(1);
  });

  it("answers a failure rather than throwing, saying what it had already applied", async () => {
    const refusing = ticket();
    refusing.client.editLabels.mockRejectedValue(new Error("Jira 400"));
    expect(await (await setup(refusing.client))({ addLabels: ["needs-info"], comment: "x" })).toEqual({ ok: false, error: "Jira 400", applied: [] });
    const failingComment = ticket();
    failingComment.client.addComment.mockRejectedValue(new Error("Jira 500"));
    expect(await (await setup(failingComment.client))({ addLabels: ["needs-info"], comment: "x" })).toEqual({ ok: false, error: "Jira 500", applied: ["+needs-info"] });
    expect(await (await setup(null))({ addLabels: ["needs-info"] })).toMatchObject({ ok: false, error: "no Jira ticket or client for this run" });
  });
});
