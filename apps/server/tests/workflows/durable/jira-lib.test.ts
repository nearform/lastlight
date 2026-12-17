/** A port's helpers for a run started from a Jira ticket (#501, 2b): its GitHub access, and posting on the ticket. */
import { describe, expect, it, vi } from "vitest";
import { githubAccess, isJiraRun, jiraEffects, JIRA_POST_EFFECT, type JiraPostResult } from "#src/workflows/durable/lib/jira.js";
import type { JiraClient } from "#src/engine/jira/client.js";
import { markdownToAdf } from "#src/engine/jira/adf.js";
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
      startedAt: new Date().toISOString(),
    } as never);
    const effect = jiraEffects({ client: client as JiraClient | null, db, })[JIRA_POST_EFFECT]!;
    const call = (step: string, markdown: string) =>
      effect({ runId: "run-1", step, args: { markdown }, input: { vars: {}, options: {} } as never, signal: new AbortController().signal }) as unknown as Promise<JiraPostResult>;
    return { db, call };
  }

  it("posts top-level on the run's ticket and links to the comment", async () => {
    const addComment = vi.fn(async () => "10200");
    const { call } = await setup({ addComment });
    expect(await call("publish:post-spec", "# Spec")).toEqual({
      ok: true,
      commentId: "10200",
      url: "https://acme.atlassian.net/browse/KAN-7?focusedCommentId=10200",
    });
    expect(addComment).toHaveBeenCalledWith("KAN-7", markdownToAdf("# Spec"));
  });

  it("posts once per step: a retried attempt gets the comment it already posted", async () => {
    const addComment = vi.fn(async () => "10200");
    const { call } = await setup({ addComment });
    await call("publish:post-spec", "# Spec");
    expect(await call("publish:post-spec", "# Spec")).toMatchObject({ ok: true, commentId: "10200" });
    expect(addComment).toHaveBeenCalledTimes(1);
  });

  it("answers ok when the comment was posted but recording it on the run failed: the spec is on the ticket", async () => {
    const addComment = vi.fn(async () => "10200");
    const { db, call } = await setup({ addComment });
    vi.spyOn(db.runs, "mergeScratch").mockRejectedValueOnce(new Error("database is locked"));
    expect(await call("publish:post-spec", "# Spec")).toEqual({
      ok: true,
      commentId: "10200",
      url: "https://acme.atlassian.net/browse/KAN-7?focusedCommentId=10200",
    });
  });

  it("answers a failure rather than throwing: Jira refusing, no client, or nothing to post", async () => {
    const refused = await setup({ addComment: vi.fn(async () => { throw new Error("Jira 500"); }) });
    expect(await refused.call("publish:post-spec", "# Spec")).toEqual({ ok: false, error: "Jira 500" });
    const noClient = await setup(null);
    expect(await noClient.call("publish:post-spec", "# Spec")).toMatchObject({ ok: false });
    const empty = await setup({ addComment: vi.fn(async () => "1") });
    expect(await empty.call("publish:post-spec", "  ")).toEqual({ ok: false, error: "nothing to post" });
  });
});
