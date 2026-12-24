/**
 * A durable run's in-place status checklist through `bootDurable` (#435
 * Phase 2; `workflows/durable/checklist.ts`): the durable form of the YAML
 * `status_checklist: true` reporter.
 *
 * - GitHub: the checklist comment is posted ONCE at the first admission, and
 *   every later `ctx.notify` with checklist meta edits it in place, including
 *   from a second boot after the run parked (a new process rebuilds the
 *   surface from the row's `scratch.notifier` / `scratch.checklist`). The
 *   footer is set; GitHub gets no completion ping. `sandboxAvailable` reads the
 *   host once (a replay returns the recorded answer).
 * - A skipped step (`sandboxAvailable` false): the step shows `skipped` with
 *   its note, and the run writes the YAML scheduler's skipped ledger row.
 * - A definition with no checklist: every non-empty message is a plain post.
 * - Slack: a failed run marks its running step failed, then the `❌` ping,
 *   then the chat closing line, in that order (what a YAML run sends).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineWorkflow, iterate, type WorkflowContext, type WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { AgentPort } from "lastlight-workflow-engine";
import type { SlackConnector } from "#src/connectors/index.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { ProgressModel } from "#src/notify/index.js";
import { registerRunEngine, type StateDb } from "#src/state/db.js";
import type { WorkflowRun } from "#src/state/workflow-run-store.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { createAdmissionController } from "#src/workflows/admission.js";
import { bootDurable, type DurableBoot } from "#src/workflows/durable/boot.js";
import { DURABLE_ENGINE } from "#src/workflows/durable/bridge.js";
import { phaseNote, postFinal, type PhaseMessages } from "#src/workflows/durable/lib/phase-notes.js";
import { sandboxAvailable } from "#src/workflows/durable/lib/sandbox.js";
import { artifactSig, artifactUrlKey } from "#src/admin/artifact-url.js";
import { LEGS } from "./support/legs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sqlite = LEGS.find((l) => l.name === "sqlite")!;

const PLAN: PhaseMessages = { onStart: "Planning #{{issueNumber}}...", onSuccess: "Planned.", onFailure: "Planning failed." };
const DEMO: PhaseMessages = { onStart: "Recording...", onSuccess: "Recorded.", onSkippedDone: "Unavailable here." };
/** Agent output with template syntax in it: it must reach the footer as written. */
const RESULT = "Demo at {{artifactBaseUrl}}/demo.mp4";

async function body(ctx: WorkflowContext<unknown>) {
  await phaseNote(ctx, "plan", "start", PLAN);
  await ctx.step("plan:work", async () => "planned");
  await phaseNote(ctx, "plan", "success", PLAN);
  const go = await ctx.approval("go", { summary: "record it?" });
  if (!go.approved) return { success: false, summary: "rejected" };
  if (!(await sandboxAvailable(ctx, "demo", { requires: "docker", image: "qa" }))) {
    await phaseNote(ctx, "demo", "skipped", DEMO);
    return { success: true, summary: "skipped" };
  }
  await phaseNote(ctx, "demo", "start", DEMO);
  const turn = await ctx.agent("demo", { prompt: "prompts/demo.md" });
  if (!turn.success) return { success: false, summary: "demo failed" };
  await phaseNote(ctx, "demo", "success", DEMO);
  await postFinal(ctx, "final", turn.output);
  return { success: true, summary: "ok" };
}

const define = (
  name: string,
  checklist: boolean,
  run = body,
  gitAccess: "read" | "repo-write" = "repo-write",
): WorkflowDefinition =>
  defineWorkflow({
    name,
    version: "1",
    options: z.object({}),
    policy: { gitAccess, workspace: "per-run" },
    ...(checklist ? { checklist: { steps: [{ key: "plan", label: "Plan" }, { key: "demo", label: "Demo" }] } } : {}),
    run: (ctx) => run(ctx as WorkflowContext<unknown>),
  });

const agent = (output: string, success = true): AgentPort => ({
  runAgent: async () => ({ success, output, turns: 1, durationMs: 1, ...(success ? {} : { error: "boom" }) }),
  runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 1 }),
});

/** A GitHub client that records the comments a run posts and edits. */
function fakeGitHub() {
  let next = 100;
  const posts: Array<{ id: number; body: string }> = [];
  const edits: Array<{ id: number; body: string }> = [];
  const github = {
    postComment: vi.fn(async (_o: string, _r: string, _n: number, body: string) => {
      const id = next++;
      posts.push({ id, body });
      return id;
    }),
    updateComment: vi.fn(async (_o: string, _r: string, id: number, body: string) => void edits.push({ id, body })),
  };
  return { github: github as unknown as GitHubClient, posts, edits };
}

let db: StateDb;
/** Shared by every boot in a test, as a deployment's store outlives its processes. */
let blobs: MemoryBlobStore;
const boots: DurableBoot[] = [];

beforeEach(async () => {
  registerRunEngine(DURABLE_ENGINE);
  db = await sqlite.open();
  blobs = new MemoryBlobStore();
});

afterEach(async () => {
  for (const b of boots.splice(0)) await b.stop().catch(() => {});
  registerRunEngine(DURABLE_ENGINE);
});

function start(opts: {
  defs: WorkflowDefinition[];
  agent: AgentPort;
  github?: GitHubClient | null;
  slack?: SlackConnector | null;
  qaChecks?: { n: number };
  qa?: boolean;
  artifactUrlKey?: Buffer;
  ticketSync?: { onRunStart(run: WorkflowRun): Promise<void> };
}) {
  const boot = bootDurable({
    db,
    config: { blobStore: { adapter: "local", root: null }, retentionDays: 30, gateTimeoutHours: null },
    executorConfig: { sandbox: "docker" },
    blobs,
    definitions: opts.defs,
    transport: { github: opts.github ?? null, slackConnector: opts.slack ?? null, db, feedbackEnabled: false },
    agent: opts.agent,
    host: {
      sandbox: "docker",
      qaImageAvailable: () => {
        if (opts.qaChecks) opts.qaChecks.n++;
        return opts.qa ?? true;
      },
    },
    publicUrl: "https://ll.example",
    ...(opts.artifactUrlKey ? { artifactUrlKey: opts.artifactUrlKey } : {}),
    ...(opts.ticketSync ? { ticketSync: opts.ticketSync } : {}),
    engine: { leaseDurationMs: 2_000, cancelPollMs: 50 },
  });
  boots.push(boot);
  const admission = createAdmissionController({ db, transports: {} as never, maxWorkflows: 2, maxQueueWaitMs: 3_600_000, durable: boot.admission });
  boot.setAdmitNext(() => admission.admitNext());
  return { boot, admission };
}

async function waitFor(boot: DurableBoot, done: () => Promise<boolean>, what: string): Promise<void> {
  for (const deadline = Date.now() + 15_000; !(await done()); ) {
    if (Date.now() > deadline) {
      const rows = (await db.runs.listRecent(5)).map((r) => ({ id: r.id, status: r.status, err: (r.context as { error?: unknown })?.error }));
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(rows)}`);
    }
    await boot.bridge.settled();
    await sleep(25);
  }
  await boot.bridge.settled();
}

const status = async (id: string) => (await db.runs.getRun(id))?.status;
const pending = async (id: string) => (await db.approvals.listForWorkflow(id)).find((a) => a.status === "pending");
const stored = async (id: string) => (await db.runs.getRun(id))?.scratch?.checklist as ProgressModel | undefined;

const issueRun = (id: string, workflow: string) => ({
  id,
  workflow,
  triggerId: "acme/widget#12",
  owner: "acme",
  repo: "widget",
  issueNumber: 12,
  vars: { owner: "acme", repo: "widget", issueNumber: 12, issueTitle: "Dark mode", branch: "lastlight/12-dark-mode" },
  optionLayers: [],
  context: { taskId: "t" },
});

describe("durable checklist on GitHub", () => {
  it("doesn't hold a run's start for the ticket sync: a Jira that never answers can't delay the first turn (#501, phase 3)", async () => {
    const gh = fakeGitHub();
    const def = define("checklist-hung", true);
    let told = false;
    const { boot, admission } = start({
      defs: [def],
      agent: agent(RESULT),
      github: gh.github,
      ticketSync: {
        onRunStart: () => {
          told = true;
          return new Promise<void>(() => {}); // never settles
        },
      },
    });
    await boot.start();
    await boot.enqueue(issueRun("wr-h1", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => !!(await pending("wr-h1")) && (await status("wr-h1")) === "paused", "the run to reach its gate");
    expect(told).toBe(true);
  });

  it("tells the ticket sync a run started even when starting its checklist throws (#501, phase 3)", async () => {
    // A failed post is swallowed by the notifier (best effort); what throws is
    // the checklist's own state write, here failing once.
    const gh = fakeGitHub();
    const mergeScratch = db.runs.mergeScratch.bind(db.runs);
    let failed = false;
    const spy = vi.spyOn(db.runs, "mergeScratch").mockImplementation(async (id, patch) => {
      if (!failed && patch && "checklist" in patch) {
        failed = true;
        throw new Error("database is locked");
      }
      return mergeScratch(id, patch);
    });
    const started: string[] = [];
    const def = define("checklist-sync", true);
    const { boot, admission } = start({
      defs: [def],
      agent: agent(RESULT),
      github: gh.github,
      ticketSync: { onRunStart: async (run) => void started.push(run.id) },
    });
    await boot.start();
    await boot.enqueue(issueRun("wr-s1", def.name));
    await admission.admitNext();
    try {
      await waitFor(boot, async () => started.length > 0, "the ticket sync's run start");
      expect(failed).toBe(true);
      expect(started).toEqual(["wr-s1"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("seeds one comment, edits it in place across a park and a second boot, sets the footer, and checks the host once", async () => {
    const gh = fakeGitHub();
    const def = define("checklist-demo", true);
    const qaChecks = { n: 0 };

    const first = start({ defs: [def], agent: agent(RESULT), github: gh.github, qaChecks });
    await first.boot.start();
    await first.boot.enqueue(issueRun("wr-c1", def.name));
    await first.admission.admitNext();
    await waitFor(first.boot, async () => !!(await pending("wr-c1")) && (await status("wr-c1")) === "paused", "the gate");
    expect(gh.posts).toHaveLength(1);
    const commentId = gh.posts[0]!.id;
    expect(gh.posts[0]!.body).toContain("checklist-demo for #12");
    expect(gh.posts[0]!.body).toContain("**Dark mode**");
    expect(gh.posts[0]!.body).toContain("Branch: [`lastlight/12-dark-mode`]");
    expect(gh.posts[0]!.body).toContain("https://ll.example/admin/?run=wr-c1");
    expect((await stored("wr-c1"))?.steps.map((s) => [s.key, s.status, s.detail])).toEqual([
      ["plan", "done", "Planned."],
      ["demo", "pending", undefined],
    ]);
    expect((await db.runs.getRun("wr-c1"))?.scratch?.notifier).toEqual({ githubCommentId: commentId });

    // A new process: nothing cached, the surface comes back from the row.
    await first.boot.stop();
    const second = start({ defs: [def], agent: agent(RESULT), github: gh.github, qaChecks });
    await second.boot.start();
    await second.boot.responder.decide((await pending("wr-c1"))!.id, true, "bob");
    await waitFor(second.boot, async () => (await status("wr-c1")) === "succeeded", "the run to finish");

    expect(gh.posts).toHaveLength(1); // no second checklist, no plain posts, no GitHub completion ping
    expect(new Set(gh.edits.map((e) => e.id))).toEqual(new Set([commentId]));
    const model = (await stored("wr-c1"))!;
    expect(model.steps.map((s) => [s.key, s.status, s.detail])).toEqual([
      ["plan", "done", "Planned."],
      ["demo", "done", "Recorded."],
    ]);
    expect(model.footer).toBe(RESULT);
    expect(gh.edits.at(-1)!.body).toContain(RESULT);
    expect(qaChecks.n).toBe(1);
  }, 30_000);

  it("a read-only workflow's checklist names no branch: it never creates one (#168)", async () => {
    const gh = fakeGitHub();
    const def = define("read-demo", true, body, "read");
    const { boot, admission } = start({ defs: [def], agent: agent(RESULT), github: gh.github });
    await boot.start();
    await boot.enqueue(issueRun("wr-r1", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => gh.posts.length > 0, "the checklist");
    expect(gh.posts[0]!.body).toContain("**Dark mode**");
    expect(gh.posts[0]!.body).not.toContain("Branch:");
  }, 30_000);

  it("a skipped step shows skipped with its note and writes the YAML's skipped ledger row", async () => {
    const gh = fakeGitHub();
    const def = define("skip-demo", true);
    const { boot, admission } = start({ defs: [def], agent: agent(RESULT), github: gh.github, qa: false });
    await boot.start();
    await boot.enqueue(issueRun("wr-k1", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => !!(await pending("wr-k1")), "the gate");
    await boot.responder.decide((await pending("wr-k1"))!.id, true, "bob");
    await waitFor(boot, async () => (await status("wr-k1")) === "succeeded", "the run to finish");

    expect((await stored("wr-k1"))?.steps.map((s) => [s.key, s.status, s.detail])).toEqual([
      ["plan", "done", "Planned."],
      ["demo", "skipped", "Unavailable here."],
    ]);
    const skipped = (await db.executions.getExecutionsForWorkflowRun("wr-k1", "acme/widget#12", def.name)).filter((e) => e.stopReason === "skipped");
    expect(skipped.map((e) => [e.skill, e.triggerId])).toEqual([["skip-demo:demo", "acme/widget#12"]]);
  }, 30_000);

  it("without a checklist on the definition, posts each non-empty message as its own comment", async () => {
    const gh = fakeGitHub();
    const def = define("plain-demo", false);
    const { boot, admission } = start({ defs: [def], agent: agent(RESULT), github: gh.github });
    await boot.start();
    await boot.enqueue(issueRun("wr-p1", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => !!(await pending("wr-p1")), "the gate");
    await boot.responder.decide((await pending("wr-p1"))!.id, true, "bob");
    await waitFor(boot, async () => (await status("wr-p1")) === "succeeded", "the run to finish");

    expect(gh.posts.map((p) => p.body)).toEqual(["Planning #12...", "Planned.", "Recording...", "Recorded.", RESULT]);
    expect(gh.edits).toEqual([]);
    expect(await stored("wr-p1")).toBeUndefined();
  }, 30_000);
});

describe("the engine's failure note (#646)", () => {
  const failing = (name: string, withChecklist: boolean) =>
    define(name, withChecklist, async (ctx) => {
      const turn = await ctx.agent("plan", { prompt: "prompts/answer.md" });
      return { success: turn.success, summary: turn.success ? "ok" : "the plan turn failed" };
    });

  it("a failed run without a checklist gets one note on its issue, linking the run", async () => {
    const gh = fakeGitHub();
    const def = failing("plain-fails", false);
    const { boot, admission } = start({ defs: [def], agent: agent("", false), github: gh.github });
    await boot.start();
    await boot.enqueue(issueRun("wr-f1", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => (await status("wr-f1")) === "failed" && gh.posts.length >= 1, "the run to fail and the note");
    expect(gh.posts.map((p) => p.body)).toEqual([expect.stringMatching(/^`plain-fails` couldn't finish\./)]);
  }, 30_000);

  it("a failed run with a checklist gets no note: the checklist says it", async () => {
    const gh = fakeGitHub();
    const def = failing("listed-fails", true);
    const { boot, admission } = start({ defs: [def], agent: agent("", false), github: gh.github });
    await boot.start();
    await boot.enqueue(issueRun("wr-f2", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => (await status("wr-f2")) === "failed", "the run to fail");
    await sleep(200);
    expect(gh.posts.some((p) => p.body.includes("couldn't finish"))).toBe(false);
  }, 30_000);
});

describe("public artifact URLs in a run's messages", () => {
  it("are posted signed when under the run's own artifactBaseUrl, and left unsigned otherwise", async () => {
    const gh = fakeGitHub();
    const key = artifactUrlKey("test-admin-secret");
    const base = "https://ll.example/admin/api/public/artifacts/acme/widget/issue-12";
    const other = "https://ll.example/admin/api/public/artifacts/acme/private/issue-1/home.png";
    const report = `![Home](${base}/home.png)\n<video src="${base}/demo.mp4" controls></video>\n![x](${other})`;
    const def = define("sign-demo", false, async (ctx) => {
      await postFinal(ctx, "final", report);
      return { success: true, summary: "ok" };
    });
    const { boot, admission } = start({ defs: [def], agent: agent(""), github: gh.github, artifactUrlKey: key });
    await boot.start();
    const run = issueRun("wr-s1", def.name);
    await boot.enqueue({ ...run, vars: { ...run.vars, artifactBaseUrl: base } });
    await admission.admitNext();
    await waitFor(boot, async () => (await status("wr-s1")) === "succeeded", "the run to finish");

    const sig = (doc: string) => artifactSig(key, { owner: "acme", repo: "widget", key: "issue-12", doc });
    expect(gh.posts.map((p) => p.body)).toEqual([
      `![Home](${base}/home.png?sig=${sig("home.png")})\n<video src="${base}/demo.mp4?sig=${sig("demo.mp4")}" controls></video>\n![x](${other})`,
    ]);
  }, 30_000);
});

describe("a reply gate that holds a checklist step (explore's socratic loop)", () => {
  it("marks the step awaiting and posts the note only once the gate row exists, runs again once answered, and records the terminal marker", async () => {
    const gh = fakeGitHub();
    // The note's text must already name the open gate: a reply that arrives
    // the moment it lands has to find a pending reply gate to resolve.
    let gateRowAtPost: boolean | undefined;
    const origPost = gh.github.postComment;
    (gh.github as { postComment: unknown }).postComment = vi.fn(async (o: string, r: string, n: number, body: string) => {
      if (body.startsWith("Question")) gateRowAtPost = (await db.approvals.listForWorkflow("wr-g1")).some((a) => a.status === "pending");
      return origPost(o, r, n, body);
    });
    const def = defineWorkflow({
      name: "gate-demo",
      version: "1",
      options: z.object({}),
      policy: { gitAccess: "read", workspace: "per-run" },
      checklist: { steps: [{ key: "ask", label: "Ask" }] },
      run: async (ctx) => {
        await phaseNote(ctx, "ask", "start");
        const loop = await iterate(ctx, {
          name: "ask",
          maxIterations: 2,
          agent: () => ({ prompt: "prompts/answer.md" }),
          until: (out) => out.includes("READY"),
          gate: { kind: "reply", step: "ask", message: ({ output }) => `${output}\n\n---\n\nreply below` },
        });
        await phaseNote(ctx, "ask", "success");
        const qa = loop.exchanges.map((e) => `${e.decision.reply}@${e.decision.by}@${e.decision.at ? "at" : "-"}`).join(",");
        return { success: true, summary: qa, terminalPhase: "complete" };
      },
    });
    let turn = 0;
    const turns: AgentPort = {
      runAgent: async () => ({ success: true, output: ++turn === 1 ? "Question {{q}}?" : "READY", turns: 1, durationMs: 1 }),
      runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 1 }),
    };
    const { boot, admission } = start({ defs: [def], agent: turns, github: gh.github });
    await boot.start();
    await boot.enqueue(issueRun("wr-g1", def.name));
    await admission.admitNext();
    await waitFor(boot, async () => !!(await pending("wr-g1")) && (await status("wr-g1")) === "paused", "the reply gate");

    const gate = (await pending("wr-g1"))!;
    expect(gate).toMatchObject({ gate: "ask_iter_1", kind: "reply" });
    expect(gateRowAtPost).toBe(true);
    // The checklist, then the note beside it (as written), and nothing else.
    expect(gh.posts.map((p) => p.body).slice(1)).toEqual(["Question {{q}}?\n\n---\n\nreply below"]);
    expect((await stored("wr-g1"))?.steps.map((s) => [s.key, s.status])).toEqual([["ask", "awaiting"]]);

    await boot.responder.reply(gate.id, "use postgres", "alice");
    await waitFor(boot, async () => (await status("wr-g1")) === "succeeded", "the run to finish");
    const run = (await db.runs.getRun("wr-g1"))!;
    expect((await stored("wr-g1"))?.steps.map((s) => [s.key, s.status])).toEqual([["ask", "done"]]);
    // The reply, who sent it and when reached the workflow.
    const snap = await boot.engine.snapshot(run.durableRunId!);
    expect(snap?.output).toMatchObject({ summary: "use postgres@alice@at" });
    // `on_success.set_phase`: the ledger's last row.
    expect(run.phaseHistory?.at(-1)).toMatchObject({ phase: "complete", success: true });
  }, 30_000);
});

describe("durable checklist on Slack", () => {
  it("a failed run marks its running step failed, then the ❌ ping, then the chat closing line", async () => {
    const sent: string[] = [];
    const updates: string[] = [];
    const slack = {
      sendMessage: vi.fn(async (_c: string, _t: string, text: string) => (sent.push(text), `ts-${sent.length}`)),
      updateMessage: vi.fn(async (_c: string, _ts: string, text: string) => void updates.push(text)),
      showTyping: vi.fn(async () => {}),
    } as unknown as SlackConnector;
    const def = define("slack-demo", true, async (ctx) => {
      await phaseNote(ctx, "plan", "start", PLAN);
      const turn = await ctx.agent("plan", { prompt: "prompts/answer.md" });
      return { success: turn.success, summary: turn.success ? "ok" : "the plan turn failed" };
    });
    const { boot, admission } = start({ defs: [def], agent: agent("", false), slack });
    await boot.start();
    await boot.enqueue({
      id: "wr-s1",
      workflow: def.name,
      triggerId: "slack:T1:C1:111.222",
      vars: { owner: "", repo: "", issueTitle: "" },
      optionLayers: [],
      context: { taskId: "t", channelId: "C1", threadId: "111.222", replyOnFinish: true },
    });
    await admission.admitNext();
    await waitFor(boot, async () => (await status("wr-s1")) === "failed" && sent.length >= 3, "the run to fail");

    expect(sent).toHaveLength(3);
    // No number and no repo: the checklist is titled by the workflow alone.
    expect(sent[0]).toMatch(/^### 🤖 slack-demo\n/);
    expect(sent[1]).toBe("❌ **slack-demo failed** — see the checklist above for the failing step.");
    expect(sent[2]).toBe("*slack-demo* failed: the plan turn failed.");
    expect((await stored("wr-s1"))?.steps.map((s) => [s.key, s.status])).toEqual([
      ["plan", "failed"],
      ["demo", "pending"],
    ]);
    expect(updates.at(-1)).toContain("❌ **Plan**");
  }, 30_000);
});

describe("durable checklist on GitHub AND Slack (an issue run started from a Slack thread)", () => {
  it("keeps both transports' handles: the comment id and the Slack ts, saved together by one publish", async () => {
    const gh = fakeGitHub();
    const slack = {
      sendMessage: vi.fn(async () => "ts-1"),
      updateMessage: vi.fn(async () => {}),
      showTyping: vi.fn(async () => {}),
    } as unknown as SlackConnector;
    const def = define("both-demo", true, async (ctx) => {
      await phaseNote(ctx, "plan", "start", PLAN);
      return { success: true, summary: "ok" };
    });
    const { boot, admission } = start({ defs: [def], agent: agent("ok"), github: gh.github, slack });
    await boot.start();
    const base = issueRun("wr-b1", def.name);
    await boot.enqueue({ ...base, context: { ...base.context, channelId: "C1", threadId: "111.222" } });
    await admission.admitNext();
    await waitFor(boot, async () => (await status("wr-b1")) === "succeeded", "the run to finish");

    expect(gh.posts).toHaveLength(1);
    // Both handles survive: each transport's save is a read-modify-write of
    // the one `scratch.notifier` record, and run concurrently they used to
    // overwrite each other, losing one handle (a restart would then post a
    // second checklist instead of editing the first).
    expect((await db.runs.getRun("wr-b1"))?.scratch?.notifier).toMatchObject({
      githubCommentId: gh.posts[0]!.id,
      slackTs: "ts-1",
      slackChannel: "C1",
      slackThread: "111.222",
    });
  }, 30_000);
});
