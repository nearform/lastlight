/**
 * A resumed run keeps the template context its dispatch rendered.
 *
 * Resume is not only boot recovery: an ADMISSION promotion (a run created
 * `queued` at the concurrency cap) and the dashboard's Retry both re-enter a
 * run through `resumeSimpleRun`. It used to rebuild only the base fields, so a
 * pr-review lost `analysisEnabled` and the PR snapshot, every analysis phase
 * skipped as "trigger rule not satisfied", and the light single-pass review
 * posted instead (nearform/lastlight#424).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

vi.mock("#src/engine/agent-executor.js", () => ({
  executeAgent: vi.fn(),
  executeCommand: vi.fn(),
}));

vi.mock("#src/admin/docker.js", () => ({
  listRunningContainers: vi.fn(async () => []),
}));

import { executeAgent } from "#src/engine/agent-executor.js";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../helpers/state-db.js";
import { configureWorkflowAssets, clearWorkflowCache } from "#src/workflows/loader.js";
import { restoredDispatchContext, resumeSimpleRun, type ResumeOptions } from "#src/workflows/resume.js";
import type { ExecutorConfig } from "#src/engine/github/profiles.js";

const mockExecuteAgent = vi.mocked(executeAgent);

// One phase gated exactly like pr-review's analysis phases, whose prompt
// renders dispatch-time keys.
const YAML = `
kind: agent
name: pr-review
phases:
  - name: analysis
    label: Analysis
    prompt: prompts/analysis.md
    skip_if:
      - "analysisEnabled != true"
`;

function config(): ExecutorConfig {
  return {
    model: "anthropic/operator-default",
    stateDir: "/tmp",
    sandboxDir: "/tmp/sandboxes",
    sessionsDir: "/tmp/sessions",
    sandbox: "none",
    buildAssets: "repo",
  };
}

describe("resumeSimpleRun — the dispatch's template context survives", () => {
  let db: StateDb;

  beforeEach(async () => {
    const builtIn = mkdtempSync(join(tmpdir(), "lastlight-resume-ctx-"));
    mkdirSync(join(builtIn, "workflows", "prompts"), { recursive: true });
    writeFileSync(join(builtIn, "workflows", "pr-review.yaml"), YAML);
    writeFileSync(join(builtIn, "workflows", "prompts", "analysis.md"), "HEAD {{headSha}} · COMMENT {{commentBody}} · REPO {{repo}} · BRANCH {{branch}} · DIR {{issueDir}}");
    configureWorkflowAssets({ builtInRoot: builtIn });
    clearWorkflowCache();
    db = await makeTestDb();
    mockExecuteAgent.mockResolvedValue({ success: true, output: "done", error: undefined, turns: 1, durationMs: 1 });
  });

  afterEach(() => {
    configureWorkflowAssets();
    clearWorkflowCache();
    vi.clearAllMocks();
  });

  const opts = (): ResumeOptions => ({
    db,
    github: null,
    config: config(),
    models: { default: "anthropic/operator-default" },
    variants: {},
    approvalConfig: {},
  });

  it("an admitted/resumed pr-review still runs its analysis, with the PR snapshot rendered", async () => {
    await db.runs.createRun({
      id: "run-1",
      workflowName: "pr-review",
      triggerId: "acme/widgets#7",
      owner: "acme",
      repo: "widgets",
      issueNumber: 7,
      currentPhase: "analysis",
      status: "running",
      context: {
        kind: "agent",
        taskId: "widgets-7-pr-review",
        branch: "feature",
        issueDir: ".lastlight/pr-7",
        // What `renderContext` + the dispatch context put on the row.
        analysisEnabled: "true",
        headSha: "abc1234",
        commentBody: "@bot review please",
        repo: "acme/widgets",
      },
      startedAt: new Date().toISOString(),
    });

    await resumeSimpleRun((await db.runs.getRun("run-1"))!, opts());

    expect(mockExecuteAgent).toHaveBeenCalledOnce();
    // `repo` stays the BARE name resume derives — the dispatch's full name
    // would break every path built from it. `branch`/`issueDir` are the stored
    // ones verbatim: `resolveRunBranch` pins `stored.branch`, so a resumed run
    // lands on the name the executor already pushed, never a re-derived one.
    expect(mockExecuteAgent.mock.calls[0]![0]).toBe(
      "HEAD abc1234 · COMMENT @bot review please · REPO widgets · BRANCH feature · DIR .lastlight/pr-7",
    );
    expect((await db.runs.getRun("run-1"))?.status).toBe("succeeded");
  });

  it("a legacy no-issue row with no stored branch/issueDir reconstructs the run-id-SUFFIXED names", async () => {
    // Pre-#524 rows didn't persist branch/issueDir, and a no-issue run has no
    // issue number to key on. Resume must fall through the SAME derivations the
    // fresh dispatch uses (`resolveRunBranch` / `buildAssetIssueKey`, both
    // sharing `shortRunId`), not its own inline copy — which omitted the suffix
    // and pointed the resume at `lastlight/<workflow>` while the run lived on
    // `lastlight/<workflow>-<runId8>`.
    await db.runs.createRun({
      id: "run-legacy-noissue",
      workflowName: "pr-review",
      // A Slack-originated no-issue run: owner/repo are empty, issueNumber unset.
      triggerId: "slack:T1/C1/1700000000.0001",
      status: "running",
      currentPhase: "analysis",
      context: {
        kind: "agent",
        // taskId was stored (it always has been); branch + issueDir were NOT.
        taskId: "pr-review-run-lega",
        analysisEnabled: "true",
        headSha: "def5678",
        commentBody: "@bot review please",
      },
      startedAt: new Date().toISOString(),
    });

    await resumeSimpleRun((await db.runs.getRun("run-legacy-noissue"))!, opts());

    expect(mockExecuteAgent).toHaveBeenCalledOnce();
    // shortRunId("run-legacy-noissue") === "run-lega".
    expect(mockExecuteAgent.mock.calls[0]![0]).toContain("BRANCH lastlight/pr-review-run-lega");
    expect(mockExecuteAgent.mock.calls[0]![0]).toContain("DIR .lastlight/pr-review-run-lega");
    expect((await db.runs.getRun("run-legacy-noissue"))?.status).toBe("succeeded");
  });

  it("a resumed repo-mode run tells the executor its own notes dir", async () => {
    await db.runs.createRun({
      id: "run-2",
      workflowName: "pr-review",
      triggerId: "acme/widgets#8",
      owner: "acme",
      repo: "widgets",
      issueNumber: 8,
      currentPhase: "analysis",
      status: "running",
      context: { kind: "agent", taskId: "widgets-8-pr-review", branch: "feature", issueDir: ".lastlight/pr-8", analysisEnabled: "true" },
      startedAt: new Date().toISOString(),
    });
    await resumeSimpleRun((await db.runs.getRun("run-2"))!, opts());
    expect((mockExecuteAgent.mock.calls[0]![1] as ExecutorConfig).notesDir).toBe(".lastlight/pr-8");
  });

  it("restoredDispatchContext keeps the template keys and drops what resume owns", () => {
    expect(
      restoredDispatchContext({
        analysisEnabled: "true",
        headSha: "abc",
        repo: "acme/widgets",
        taskId: "t",
        models: {},
        error: "old failure",
      }),
    ).toEqual({ analysisEnabled: "true", headSha: "abc" });
  });
});

describe("resumeSimpleRun — a Jira run re-reads its ticket (#501, 1c)", () => {
  let db: StateDb;
  const adf = (t: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });

  beforeEach(async () => {
    const builtIn = mkdtempSync(join(tmpdir(), "lastlight-resume-jira-"));
    mkdirSync(join(builtIn, "workflows", "prompts"), { recursive: true });
    writeFileSync(
      join(builtIn, "workflows", "ticket-reply.yaml"),
      "kind: agent\nname: ticket-reply\nphases:\n  - name: respond\n    prompt: prompts/p.md\n",
    );
    writeFileSync(join(builtIn, "workflows", "prompts", "p.md"), "TICKET {{jira.key}}\nTITLE {{issueTitle}}\nBODY {{issueBody}}");
    configureWorkflowAssets({ builtInRoot: builtIn });
    clearWorkflowCache();
    db = await makeTestDb();
    mockExecuteAgent.mockResolvedValue({ success: true, output: "done", error: undefined, turns: 1, durationMs: 1 });
    await db.runs.createRun({
      id: "jira-run",
      workflowName: "ticket-reply",
      triggerId: "jira:acme.atlassian.net:KAN-1",
      owner: "acme",
      repo: "widgets",
      currentPhase: "respond",
      status: "running",
      context: {
        kind: "agent",
        taskId: "widgets-ticket-reply",
        // What the router passed, as the first dispatch stored it.
        jira: { key: "KAN-1", url: "https://acme.atlassian.net/browse/KAN-1", commentId: "105" },
      },
      startedAt: new Date().toISOString(),
    } as Parameters<StateDb["runs"]["createRun"]>[0]);
  });

  afterEach(() => {
    configureWorkflowAssets();
    clearWorkflowCache();
    vi.clearAllMocks();
  });

  const opts = (jiraClient: unknown): ResumeOptions => ({
    db,
    github: null,
    config: config(),
    models: { default: "anthropic/operator-default" },
    variants: {},
    approvalConfig: {},
    jiraClient: jiraClient as ResumeOptions["jiraClient"],
  });

  it("renders the ticket as it is now: summary, description, threaded comments, without the triggering one", async () => {
    const client = {
      getIssue: vi.fn(async () => ({ key: "KAN-1", summary: "Login is slow", description: adf("Fresh description."), labels: [], components: [], status: null })),
      getRecentComments: vi.fn(async () => [
        { id: "100", authorAccountId: "acc-grace", authorName: "Grace", body: adf("Only on staging?") },
        { id: "101", parentId: "100", authorAccountId: "bot", authorName: "Last Light", body: adf("Looks like the session lookup.") },
        { id: "105", authorAccountId: "acc-ada", authorName: "Ada", body: adf("@last-light why?") },
      ]),
      myself: vi.fn(async () => ({ accountId: "bot" })),
    };
    await resumeSimpleRun((await db.runs.getRun("jira-run"))!, opts(client));
    const prompt = mockExecuteAgent.mock.calls[0]![0];
    // The run still knows which ticket it's about.
    expect(prompt).toContain("TICKET KAN-1");
    expect(prompt).toContain("TITLE Login is slow");
    expect(prompt).toContain("Jira ticket KAN-1: Login is slow\nhttps://acme.atlassian.net/browse/KAN-1\nRepo: acme/widgets");
    expect(prompt).toContain("Fresh description.");
    expect(prompt).toContain("Grace:\nOnly on staging?\n\n    Reply from You (Last Light):\n    Looks like the session lookup.");
    expect(prompt).not.toContain("@last-light why?");
  });

  it("falls back to the ticket's header and link when the ticket can't be read", async () => {
    const client = {
      getIssue: vi.fn(async () => {
        throw new Error("Jira 503");
      }),
      getRecentComments: vi.fn(async () => []),
      myself: vi.fn(async () => ({ accountId: "bot" })),
    };
    await resumeSimpleRun((await db.runs.getRun("jira-run"))!, opts(client));
    const prompt = mockExecuteAgent.mock.calls[0]![0];
    expect(prompt).toContain("TITLE Jira ticket KAN-1");
    expect(prompt).toContain("Jira ticket KAN-1\nhttps://acme.atlassian.net/browse/KAN-1\nRepo: acme/widgets");
  });
});
