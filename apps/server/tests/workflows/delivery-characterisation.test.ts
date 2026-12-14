/**
 * Characterisation of WHERE a run's output is delivered today, for each kind of
 * subject (GitHub issue, GitHub PR, Slack thread, Jira ticket, none) on each path that
 * decides it: a fresh dispatch (`buildRunDelivery`), queue expiry (admission)
 * and restart-resume (`resumeSimpleRun`).
 *
 * These pin current behaviour, quirks included — rows marked QUIRK are not
 * endorsements. They exist so the delivery refactor (#501 plan §10, phase
 * 1c-0b) can prove it changed nothing: a row changes only on purpose, in a
 * commit that says so. Rows marked JIRA (1c) are new behaviour: Jira delivery
 * arrived after the refactor (#501 phase 1c). (The admission ack's delete-on-admit and rewrite-on-
 * expiry for GitHub are already pinned in `admission.test.ts`.)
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
vi.mock("#src/engine/feedback/slack.js", async (orig) => ({
  ...(await orig<typeof import("#src/engine/feedback/slack.js")>()),
  registerSlackAnchor: vi.fn(async () => {}),
}));

import { executeAgent } from "#src/engine/agent-executor.js";
import { registerSlackAnchor } from "#src/engine/feedback/slack.js";
import type { StateDb } from "#src/state/db.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { SlackConnector, SessionManager } from "#src/connectors/index.js";
import type { JiraClient } from "#src/engine/jira/client.js";
import { markdownToAdf } from "#src/engine/jira/adf.js";
import { buildRunDelivery, type RunDeliveryTarget } from "#src/notify/run-delivery.js";
import { createAdmissionController } from "#src/workflows/admission.js";
import { resumeSimpleRun, type ResumeOptions } from "#src/workflows/resume.js";
import { configureWorkflowAssets, clearWorkflowCache } from "#src/workflows/loader.js";
import { makeTestDb } from "../helpers/state-db.js";

const mockExecuteAgent = vi.mocked(executeAgent);
const mockAnchor = vi.mocked(registerSlackAnchor);

function fakes() {
  return {
    github: {
      postComment: vi.fn(async () => 101),
      updateComment: vi.fn(async (_owner: string, _repo: string, _commentId: number, _body: string) => {}),
      deleteComment: vi.fn(async (_owner: string, _repo: string, _commentId: number) => {}),
    },
    slack: {
      sendMessage: vi.fn(async () => "ts-1"),
      updateMessage: vi.fn(async () => {}),
      showTyping: vi.fn(async () => {}),
    },
    sessionManager: { findActiveThreadSession: vi.fn(async () => null) },
    jira: {
      addComment: vi.fn(async (_key: string, _body: unknown, _opts?: unknown) => "10010"),
      updateComment: vi.fn(async (_key: string, _commentId: string, _body: unknown) => {}),
      deleteComment: vi.fn(async (_key: string, _commentId: string) => {}),
    },
  };
}
type Fakes = ReturnType<typeof fakes>;

const SLACK = { triggerId: "slack:T1:C1:111.222", channelId: "C1", threadId: "111.222" };
const JIRA_TRIGGER = "jira:acme.atlassian.net:KAN-1";
const MODEL = { title: "run", steps: [{ key: "a", label: "A", status: "pending" as const }] };

let db: StateDb;
let f: Fakes;

beforeEach(async () => {
  configureWorkflowAssets();
  clearWorkflowCache();
  db = await makeTestDb();
  f = fakes();
  mockAnchor.mockClear();
});

afterEach(() => {
  configureWorkflowAssets();
  clearWorkflowCache();
  vi.clearAllMocks();
});

describe("fresh dispatch — buildRunDelivery", () => {
  function deliver(target: Partial<RunDeliveryTarget>, opts: { feedback?: boolean } = {}) {
    return buildRunDelivery(
      {
        github: f.github as unknown as GitHubClient,
        slackConnector: f.slack as unknown as SlackConnector,
        db,
        sessionManager: f.sessionManager as unknown as SessionManager,
        feedbackEnabled: opts.feedback ?? true,
      },
      {
        workflowName: "answer",
        owner: "acme",
        repo: "widgets",
        issueNumber: undefined,
        triggerId: undefined,
        channelId: undefined,
        threadId: undefined,
        jira: undefined,
        ...target,
      },
    );
  }

  async function startChecklist(d: ReturnType<typeof deliver>) {
    await db.runs.createRun({
      id: "run-1",
      workflowName: "build",
      triggerId: "acme/widgets#42",
      currentPhase: "a",
      status: "running",
      startedAt: new Date().toISOString(),
    });
    await d.onRunStart("run-1");
    await d.reporter!.start(MODEL);
  }

  it("GitHub issue: posts on the issue and returns where the comment landed", async () => {
    const d = deliver({ issueNumber: 42 });
    expect(await d.postComment!("hello")).toEqual({ surface: "github", commentId: 101 });
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 42, "hello");
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
    expect(d.reporter).toBeUndefined(); // answer has no status checklist
  });

  it("GitHub issue + checklist workflow: the checklist is one GitHub comment, its id kept in scratch", async () => {
    const d = deliver({ workflowName: "build", issueNumber: 42 });
    await startChecklist(d);
    expect(f.github.postComment).toHaveBeenCalledOnce();
    expect(f.github.postComment.mock.calls[0]!.slice(0, 3)).toEqual(["acme", "widgets", 42]);
    await vi.waitFor(async () =>
      expect((await db.runs.getRun("run-1"))?.scratch?.notifier).toEqual({ githubCommentId: 101 }),
    );
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
  });

  it("Slack thread + checklist workflow: the checklist is one Slack message, its ts and thread kept in scratch", async () => {
    const d = deliver({ workflowName: "build", ...SLACK });
    await startChecklist(d);
    expect(f.slack.sendMessage).toHaveBeenCalledOnce();
    await vi.waitFor(async () =>
      expect((await db.runs.getRun("run-1"))?.scratch?.notifier).toEqual({
        slackTs: "ts-1",
        slackChannel: "C1",
        slackThread: "111.222",
      }),
    );
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("CHANGED (#435 slice 11) — GitHub PR with only prNumber: posts and keeps the checklist on the PR, as durable", async () => {
    // A PR is its own GitHub issue number: the failed-checks route and the cron
    // fan-outs dispatch pr-fix / dependabot-ci-fix with `prNumber` alone.
    const d = deliver({ workflowName: "pr-fix", prNumber: 8 });
    expect(await d.postComment!("hello")).toEqual({ surface: "github", commentId: 101 });
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 8, "hello");
    expect(d.reporter).toBeDefined();
    await startChecklist(d);
    expect(f.github.postComment.mock.calls[1]!.slice(0, 3)).toEqual(["acme", "widgets", 8]);
  });

  it("an issue number wins over a PR number", async () => {
    const d = deliver({ issueNumber: 42, prNumber: 8 });
    await d.postComment!("hello");
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 42, "hello");
  });

  it("Slack thread: posts in the thread, returns no id, registers a feedback anchor, records the transcript", async () => {
    const d = deliver(SLACK);
    await d.onRunStart("run-9");
    expect(await d.postComment!("hello")).toBeUndefined();
    expect(f.slack.sendMessage).toHaveBeenCalledWith("C1", "111.222", "hello");
    expect(mockAnchor).toHaveBeenCalledWith(db, {
      channelId: "C1",
      threadId: "111.222",
      messageId: "ts-1",
      workflowRunId: "run-9",
      workflowName: "answer",
    });
    expect(f.sessionManager.findActiveThreadSession).toHaveBeenCalledWith("slack", "C1", "111.222", {
      includeStale: true,
    });
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("Slack thread with feedback off: no anchor", async () => {
    const d = deliver(SLACK, { feedback: false });
    await d.postComment!("hello");
    expect(mockAnchor).not.toHaveBeenCalled();
  });

  it("Slack thread: a failed send is swallowed, and nothing is recorded", async () => {
    f.slack.sendMessage.mockRejectedValueOnce(new Error("slack down"));
    const d = deliver(SLACK);
    await expect(d.postComment!("hello")).resolves.toBeUndefined();
    expect(mockAnchor).not.toHaveBeenCalled();
    expect(f.sessionManager.findActiveThreadSession).not.toHaveBeenCalled();
  });

  it("Slack thread: a failed feedback anchor also skips the transcript record", async () => {
    mockAnchor.mockRejectedValueOnce(new Error("db busy"));
    const d = deliver(SLACK);
    await d.onRunStart("run-9");
    await expect(d.postComment!("hello")).resolves.toBeUndefined();
    expect(f.slack.sendMessage).toHaveBeenCalledOnce();
    expect(f.sessionManager.findActiveThreadSession).not.toHaveBeenCalled();
  });

  it("CHANGED (1c-0b) — a non-number issue number (an untyped /api/run context) posts nowhere", async () => {
    // The run request already drops it (index.ts keeps issueNumber only when
    // it's a number), so the run is a no-issue run everywhere else; the old
    // plain poster alone still posted to the issue.
    const d = deliver({ issueNumber: "42" });
    expect(d.postComment).toBeUndefined();
  });

  it("Slack thread + GitHub issue: plain posts go to Slack only", async () => {
    const d = deliver({ ...SLACK, issueNumber: 42 });
    await d.postComment!("hello");
    expect(f.slack.sendMessage).toHaveBeenCalledOnce();
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("QUIRK — Slack thread + GitHub issue + checklist workflow: the checklist goes to BOTH", async () => {
    const d = deliver({ ...SLACK, workflowName: "build", issueNumber: 42 });
    await startChecklist(d);
    expect(f.github.postComment).toHaveBeenCalledOnce();
    expect(f.slack.sendMessage).toHaveBeenCalledOnce();
  });

  it("QUIRK — Slack channel/thread WITHOUT a slack: trigger id: plain posts go to GitHub, the checklist to both", async () => {
    const plain = deliver({ channelId: "C1", threadId: "111.222", issueNumber: 42 });
    await plain.postComment!("hello");
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 42, "hello");
    expect(f.slack.sendMessage).not.toHaveBeenCalled();

    f = fakes();
    const checklist = deliver({ channelId: "C1", threadId: "111.222", issueNumber: 42, workflowName: "build" });
    await startChecklist(checklist);
    expect(f.github.postComment).toHaveBeenCalledOnce();
    expect(f.slack.sendMessage).toHaveBeenCalledOnce();
  });

  it("a slack: trigger with Slack not configured: plain posts fall back to the GitHub issue", async () => {
    const d = buildRunDelivery(
      { github: f.github as unknown as GitHubClient, slackConnector: null, db, feedbackEnabled: true },
      { workflowName: "answer", owner: "acme", repo: "widgets", issueNumber: 42, jira: undefined, ...SLACK },
    );
    await d.postComment!("hello");
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 42, "hello");
  });

  it("QUIRK — issue number 0: no plain poster, but the checklist still goes to GitHub", async () => {
    expect(deliver({ issueNumber: 0 }).postComment).toBeUndefined();
    const d = deliver({ workflowName: "build", issueNumber: 0 });
    await startChecklist(d);
    expect(f.github.postComment.mock.calls[0]!.slice(0, 3)).toEqual(["acme", "widgets", 0]);
  });

  it("QUIRK — an empty channel/thread still counts as a Slack thread on a fresh dispatch", async () => {
    const d = deliver({ triggerId: "slack:T1::", channelId: "", threadId: "" });
    await d.postComment!("hello");
    expect(f.slack.sendMessage).toHaveBeenCalledWith("", "", "hello");
  });

  it("no subject: no poster and no checklist", () => {
    const d = deliver({ workflowName: "build" });
    expect(d.postComment).toBeUndefined();
    expect(d.reporter).toBeUndefined();
  });

  describe("JIRA (1c)", () => {
    const jiraDeliver = (over: Partial<RunDeliveryTarget> = {}, jiraClient: unknown = f.jira) =>
      buildRunDelivery(
        {
          github: f.github as unknown as GitHubClient,
          slackConnector: f.slack as unknown as SlackConnector,
          db,
          jiraClient: jiraClient as JiraClient | null,
          feedbackEnabled: true,
        },
        {
          workflowName: "answer",
          owner: "acme",
          repo: "widgets",
          issueNumber: undefined,
          triggerId: JIRA_TRIGGER,
          channelId: undefined,
          threadId: undefined,
          jira: undefined,
          ...over,
        },
      );

    it("a Jira ticket: each message is a comment on the ticket, in ADF, returning where it landed", async () => {
      const d = jiraDeliver();
      expect(await d.postComment!("**hello**")).toEqual({ surface: "jira", key: "KAN-1", commentId: "10010" });
      expect(f.jira.addComment).toHaveBeenCalledWith("KAN-1", markdownToAdf("**hello**"), { parentId: undefined });
      expect(f.github.postComment).not.toHaveBeenCalled();
      expect(f.slack.sendMessage).not.toHaveBeenCalled();
    });

    it("a comment-started Jira run replies in that comment's thread", async () => {
      const d = jiraDeliver({ jira: { key: "KAN-1", commentId: "10005", threadRootId: "10001" } });
      await d.postComment!("hello");
      expect(f.jira.addComment).toHaveBeenCalledWith("KAN-1", markdownToAdf("hello"), { parentId: "10001" });
    });

    it("Jira not configured: posts nowhere, not even to the mapped repo", () => {
      expect(jiraDeliver({}, null).postComment).toBeUndefined();
    });

    it("a failed Jira post is swallowed (best effort)", async () => {
      f.jira.addComment.mockRejectedValueOnce(new Error("Jira 503"));
      await expect(jiraDeliver().postComment!("hello")).resolves.toBeUndefined();
    });

    it("a checklist workflow gets no checklist on Jira yet (phase 3): its messages are plain comments", () => {
      const d = jiraDeliver({ workflowName: "build" });
      expect(d.reporter).toBeUndefined();
      expect(d.postComment).toBeDefined();
    });

    it("no typing indicator", () => {
      jiraDeliver().onPhaseStart();
      expect(f.slack.showTyping).not.toHaveBeenCalled();
    });
  });

  it("typing indicator: only when posting to a Slack thread", () => {
    deliver(SLACK).onPhaseStart();
    expect(f.slack.showTyping).toHaveBeenCalledWith("C1", "111.222", "111.222");

    f.slack.showTyping.mockClear();
    deliver({ channelId: "C1", threadId: "111.222", issueNumber: 42 }).onPhaseStart();
    expect(f.slack.showTyping).not.toHaveBeenCalled();
  });
});

describe("queue expiry — admission sweep", () => {
  async function expire(run: { id: string; triggerId: string; issueNumber?: number; context?: Record<string, unknown>; scratch?: Record<string, unknown> }) {
    await db.runs.createRun({
      workflowName: "explore",
      currentPhase: "socratic",
      status: "queued",
      startedAt: new Date(Date.now() - 3_600_000).toISOString(),
      owner: "acme",
      repo: "widgets",
      ...run,
    } as Parameters<StateDb["runs"]["createRun"]>[0]);
    const ctrl = createAdmissionController({
      db,
      resumeOpts: {
        db,
        github: f.github as unknown as GitHubClient,
        config: { model: "m", stateDir: "/tmp", sandboxDir: "/tmp", sessionsDir: "/tmp", sandbox: "none", buildAssets: "repo" },
        slackConnector: f.slack as unknown as SlackConnector,
        sessionManager: f.sessionManager as unknown as SessionManager,
        jiraClient: f.jira as unknown as JiraClient,
      },
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.sweep();
    // The expiry notice is fire-and-forget.
    await new Promise((r) => setTimeout(r, 20));
  }

  it("Slack-triggered run: a new message in its stored thread, recorded into the conversation", async () => {
    await expire({ id: "slack-q", triggerId: "slack:T1:C1:111.222", context: { channelId: "C1", threadId: "111.222" } });
    expect(f.slack.sendMessage).toHaveBeenCalledWith("C1", "111.222", "Workflow `explore` was dropped from queue after waiting too long.");
    expect(f.sessionManager.findActiveThreadSession).toHaveBeenCalledWith("slack", "C1", "111.222", { includeStale: true });
    expect(f.github.postComment).not.toHaveBeenCalled();
    expect(f.github.updateComment).not.toHaveBeenCalled();
  });

  it("JIRA (1c) — a Jira-triggered run: its queued notice on the ticket is rewritten, nothing new is posted", async () => {
    await expire({ id: "jira-q", triggerId: JIRA_TRIGGER, scratch: { queuedAck: { surface: "jira", key: "KAN-1", commentId: "10010" } } });
    expect(f.jira.updateComment).toHaveBeenCalledWith(
      "KAN-1",
      "10010",
      markdownToAdf("Workflow `explore` was dropped from queue after waiting too long."),
    );
    expect(f.jira.addComment).not.toHaveBeenCalled();
    expect(f.github.updateComment).not.toHaveBeenCalled();
  });

  it("CHANGED (1c-0b) — Slack-triggered run with no stored thread: its GitHub queued notice is rewritten, nothing new is posted", async () => {
    await expire({ id: "slack-q2", triggerId: "slack:T1:C1:111.222", issueNumber: 7, scratch: { queuedAck: { commentId: 77 } } });
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
    expect(f.github.updateComment).toHaveBeenCalledWith("acme", "widgets", 77, "Workflow `explore` was dropped from queue after waiting too long.");
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("CHANGED (1c-0b) — Slack-triggered run with a thread AND a GitHub queued notice: both are told", async () => {
    // Queued while Slack wasn't configured (the notice went to GitHub),
    // expired after it was.
    await expire({
      id: "slack-q3",
      triggerId: "slack:T1:C1:111.222",
      issueNumber: 7,
      context: { channelId: "C1", threadId: "111.222" },
      scratch: { queuedAck: { commentId: 77 } },
    });
    const msg = "Workflow `explore` was dropped from queue after waiting too long.";
    expect(f.github.updateComment).toHaveBeenCalledWith("acme", "widgets", 77, msg);
    expect(f.slack.sendMessage).toHaveBeenCalledWith("C1", "111.222", msg);
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("a failed rewrite of the GitHub queued notice still sends the Slack message", async () => {
    f.github.updateComment.mockRejectedValueOnce(new Error("Not Found"));
    await expire({
      id: "slack-q4",
      triggerId: "slack:T1:C1:111.222",
      issueNumber: 7,
      context: { channelId: "C1", threadId: "111.222" },
      scratch: { queuedAck: { commentId: 77 } },
    });
    expect(f.github.updateComment).toHaveBeenCalledOnce();
    expect(f.slack.sendMessage).toHaveBeenCalledWith("C1", "111.222", "Workflow `explore` was dropped from queue after waiting too long.");
  });
});

describe("queue admission — the queued notice", () => {
  it("is deleted by its stored GitHub comment id, even when the run's messages now go to Slack", async () => {
    // Queued while Slack wasn't configured (so the notice went to GitHub),
    // admitted after a restart with Slack configured.
    await db.runs.createRun({
      id: "q-slack-gh",
      workflowName: "explore",
      triggerId: "slack:T1:C1:111.222",
      owner: "acme",
      repo: "widgets",
      issueNumber: 7,
      currentPhase: "socratic",
      status: "queued",
      startedAt: new Date().toISOString(),
      context: { channelId: "C1", threadId: "111.222" },
      scratch: { queuedAck: { commentId: 77 } },
    } as Parameters<StateDb["runs"]["createRun"]>[0]);
    const ctrl = createAdmissionController({
      db,
      resumeOpts: {
        db,
        github: f.github as unknown as GitHubClient,
        config: { model: "m", stateDir: "/tmp", sandboxDir: "/tmp", sessionsDir: "/tmp", sandbox: "none", buildAssets: "repo" },
        slackConnector: f.slack as unknown as SlackConnector,
        sessionManager: f.sessionManager as unknown as SessionManager,
        jiraClient: f.jira as unknown as JiraClient,
      },
      maxWorkflows: 4,
      maxQueueWaitMs: 60 * 60_000,
    });
    await ctrl.admitNext();
    await vi.waitFor(() => expect(f.github.deleteComment).toHaveBeenCalledWith("acme", "widgets", 77));
  });

  it("JIRA (1c) — a Jira run's notice is deleted from its ticket, and nothing on GitHub is touched", async () => {
    await db.runs.createRun({
      id: "q-jira",
      workflowName: "explore",
      triggerId: JIRA_TRIGGER,
      owner: "acme",
      repo: "widgets",
      currentPhase: "socratic",
      status: "queued",
      startedAt: new Date().toISOString(),
      scratch: { queuedAck: { surface: "jira", key: "KAN-1", commentId: "10010" } },
    } as Parameters<StateDb["runs"]["createRun"]>[0]);
    const ctrl = createAdmissionController({
      db,
      resumeOpts: {
        db,
        github: f.github as unknown as GitHubClient,
        config: { model: "m", stateDir: "/tmp", sandboxDir: "/tmp", sessionsDir: "/tmp", sandbox: "none", buildAssets: "repo" },
        jiraClient: f.jira as unknown as JiraClient,
      },
      maxWorkflows: 4,
      maxQueueWaitMs: 60 * 60_000,
    });
    await ctrl.admitNext();
    await vi.waitFor(() => expect(f.jira.deleteComment).toHaveBeenCalledWith("KAN-1", "10010"));
    expect(f.github.deleteComment).not.toHaveBeenCalled();
  });
});

describe("restart-resume — resumeSimpleRun", () => {
  const PLAIN = `
kind: agent
name: reply-once
phases:
  - name: respond
    prompt: prompts/p.md
    output_var: out
    messages:
      on_success: "reply: {{out}}"
`;
  const CHECKLIST = `
kind: agent
name: tracked
status_checklist: true
phases:
  - name: respond
    label: Respond
    prompt: prompts/p.md
    messages:
      on_success: "step done"
`;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "lastlight-delivery-"));
    mkdirSync(join(root, "workflows", "prompts"), { recursive: true });
    writeFileSync(join(root, "workflows", "reply-once.yaml"), PLAIN);
    writeFileSync(join(root, "workflows", "tracked.yaml"), CHECKLIST);
    writeFileSync(join(root, "workflows", "prompts", "p.md"), "go");
    configureWorkflowAssets({ builtInRoot: root });
    clearWorkflowCache();
    mockExecuteAgent.mockResolvedValue({ success: true, output: "done", error: undefined, turns: 1, durationMs: 1 });
  });

  const opts = (): ResumeOptions => ({
    db,
    github: f.github as unknown as GitHubClient,
    config: { model: "m", stateDir: "/tmp", sandboxDir: "/tmp/sb", sessionsDir: "/tmp/s", sandbox: "none", buildAssets: "repo" },
    models: { default: "m" },
    variants: {},
    approvalConfig: {},
    slackConnector: f.slack as unknown as SlackConnector,
    sessionManager: f.sessionManager as unknown as SessionManager,
    jiraClient: f.jira as unknown as JiraClient,
  });

  /** A message in the stored thread, recorded into its conversation — no feedback anchor on resume. */
  function expectThreadMessage(text: string) {
    expect(f.slack.sendMessage).toHaveBeenCalledWith("C1", "111.222", text);
    expect(f.sessionManager.findActiveThreadSession).toHaveBeenCalledWith("slack", "C1", "111.222", { includeStale: true });
    expect(mockAnchor).not.toHaveBeenCalled();
  }

  /** The fields a row varies on; the rest is a running row at phase `respond`. */
  interface Seed {
    id: string;
    workflowName: string;
    triggerId: string;
    owner?: string;
    repo?: string;
    issueNumber?: number;
    context?: Record<string, unknown>;
    scratch?: Record<string, unknown>;
  }

  async function resume(run: Seed) {
    await db.runs.createRun({
      currentPhase: "respond",
      status: "running",
      startedAt: new Date().toISOString(),
      ...run,
      context: { kind: "agent", taskId: `t-${run.id}`, ...(run.context ?? {}) },
    } as Parameters<StateDb["runs"]["createRun"]>[0]);
    await resumeSimpleRun((await db.runs.getRun(run.id))!, opts());
  }

  it("GitHub issue: posts on the issue", async () => {
    await resume({ id: "gh", workflowName: "reply-once", triggerId: "acme/widgets#7", owner: "acme", repo: "widgets", issueNumber: 7 });
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 7, "reply: done");
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
  });

  it("Slack thread: posts in the stored thread and records it, with no feedback anchor", async () => {
    await resume({ id: "sl", workflowName: "reply-once", triggerId: "slack:T1:C1:111.222", context: { channelId: "C1", threadId: "111.222" } });
    expectThreadMessage("reply: done");
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("an empty stored channel/thread counts as none on resume: falls back to the GitHub issue", async () => {
    await resume({
      id: "sl-empty",
      workflowName: "reply-once",
      triggerId: "slack:T1::",
      owner: "acme",
      repo: "widgets",
      issueNumber: 7,
      context: { channelId: "", threadId: "" },
    });
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
    expect(f.github.postComment).toHaveBeenCalledWith("acme", "widgets", 7, "reply: done");
  });

  it("JIRA (1c) — a Jira run: posts on its ticket, keyed by the stored trigger id", async () => {
    await resume({
      id: "jira-r",
      workflowName: "reply-once",
      triggerId: JIRA_TRIGGER,
      owner: "acme",
      repo: "widgets",
      context: { jira: { key: "KAN-1", commentId: "10005", threadRootId: "10001" } },
    });
    // Still in the triggering comment's thread, read back from the stored handle.
    expect(f.jira.addComment).toHaveBeenCalledWith("KAN-1", markdownToAdf("reply: done"), { parentId: "10001" });
    expect(f.github.postComment).not.toHaveBeenCalled();
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
  });

  it("QUIRK — Slack run with no stored channel/thread and no issue: posts nowhere", async () => {
    await resume({ id: "sl-bare", workflowName: "reply-once", triggerId: "slack:T1:C1:111.222" });
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("GitHub issue + checklist workflow: re-attaches to the stored checklist comment", async () => {
    await resume({
      id: "gh-ck",
      workflowName: "tracked",
      triggerId: "acme/widgets#7",
      owner: "acme",
      repo: "widgets",
      issueNumber: 7,
      scratch: { notifier: { githubCommentId: 555 } },
    });
    expect(f.github.updateComment.mock.calls.some((c) => c[2] === 555)).toBe(true);
    // The step message lands in the checklist, not in a comment of its own.
    expect(f.github.postComment).not.toHaveBeenCalled();
  });

  it("QUIRK — issue number 0 on resume: no poster and no checklist (a fresh dispatch does post the #0 checklist)", async () => {
    await resume({ id: "gh-0", workflowName: "tracked", triggerId: "acme/widgets#0", owner: "acme", repo: "widgets", issueNumber: 0 });
    expect(f.github.postComment).not.toHaveBeenCalled();
    expect(f.github.updateComment).not.toHaveBeenCalled();
    expect(f.slack.sendMessage).not.toHaveBeenCalled();
  });

  it("QUIRK — Slack thread + checklist workflow: no checklist on resume, plain thread messages instead", async () => {
    await resume({
      id: "sl-ck",
      workflowName: "tracked",
      triggerId: "slack:T1:C1:111.222",
      context: { channelId: "C1", threadId: "111.222" },
    });
    expect(f.slack.updateMessage).not.toHaveBeenCalled();
    expect(f.slack.sendMessage).toHaveBeenCalledOnce();
    expectThreadMessage("step done");
    expect(f.github.postComment).not.toHaveBeenCalled();
  });
});
