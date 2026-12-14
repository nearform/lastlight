/**
 * Slack twins (#435 Phase 2, slice 10): workflows started and steered from a
 * Slack thread, once on each engine, against the FakeSlack (`./fake-slack.ts`).
 * Each history carries the normalised Slack transcript, so a Slack difference
 * between the engines fails the twin check like a GitHub one does.
 *
 *  - `slack-answer`: an @mention the classifier calls QUESTION runs `answer`
 *    in the thread: the dispatcher's start ack, the start note, the answer,
 *    the closing line; feedback anchors on the workflow's own messages.
 *  - `slack-explore`: an @mention the classifier calls EXPLORE runs `explore`
 *    with its checklist in the thread, edited in place; the first round's
 *    question parks it on the reply gate; restartServer(); a plain thread
 *    reply (no mention) is the answer; READY; synthesize; publish files the
 *    spec as a new issue in `EXPLORE_DEFAULT_REPO`.
 *  - `slack-build`: `build owner/repo#N` @mentioned in a channel (the real
 *    Slack route) runs `build` on the issue with the thread as its requester
 *    (#501 §10): keyed on the issue, the checklist on both surfaces, the
 *    approval note in the thread with Block Kit Approve/Reject buttons; a
 *    signed click on Approve (the interactivity endpoint) resumes it to the PR.
 *  - `slack-build-approve-text` / `slack-build-reject-text`: the same run,
 *    resolved by typing `approve` (a plain thread reply) or `@bot reject
 *    <reason>` in the thread.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as answer, START_NOTE } from "#src/workflows/durable/workflows/answer.js";
import { definition as explore } from "#src/workflows/durable/workflows/explore.js";
import { definition as build } from "#src/workflows/durable/workflows/build.js";
import { BRANCH, FILES, ISSUE as BUILD_ISSUE, LABELS, registerBuildScripts } from "./build-fixtures.js";
import { defaultHelperReply, startHarness, type Harness, type History } from "./harness.js";
import { SLACK_CHANNEL } from "./fake-slack.js";
import { expectTwinHistories, twins, type Twin } from "./twins.js";

const USER = "U0ALICE";
const USERS = { [USER]: "alice" };
const usage = { input: 1000, output: 50 };

/** The classifier's verdict for every Slack message; the screener says clean. */
const classifyAs = (intent: string, repo: string) => (req: { system: string }) =>
  /INJECTION:/.test(req.system) ? defaultHelperReply(req) : `INTENT: ${intent}\nREPO: ${repo}\nISSUE: NONE\nREASON: NONE`;

/** Wait until `pick` holds, polling the harness state (never a fixed sleep). */
async function until(h: Harness, label: string, pick: () => boolean, timeoutMs = 120_000): Promise<void> {
  await h.waitForRun((runs) => (pick() ? (runs[0] ?? ({} as never)) : undefined), { label, timeoutMs });
}

const ANSWER = "Routing is deterministic code (`src/engine/router.ts`); only intent classification calls a model.";

for (const twin of twins("slack-answer", answer)) {
  describe(`e2e: answer from Slack (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        slack: { users: USERS },
        models: { answer: "answer" },
        helperLlm: classifyAs("QUESTION", "acme/widgets"),
      });
      script = registerScript("answer", [
        {
          text: ANSWER,
          usage,
          expect: (ctx) => {
            if (!ctx.prompt.includes("how does routing compare to Eve")) throw new Error("prompt is missing the Slack question");
          },
        },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("answers in the thread: ack, start note, answer, closing line; anchors on the run's messages", async () => {
      const { event, ts: root } = h.slack!.userMessage({ user: USER, text: "how does routing compare to Eve in acme/widgets?", mention: true });
      expect(await h.deliverSlackEvent(event)).toBe(200);

      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "answer" && ["succeeded", "failed"].includes(r.status)),
        { label: "answer to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();
      // The closing line is posted after the row flips: wait for it.
      await until(h, "the closing line", () => h.slack!.thread(SLACK_CHANNEL, root).some((m) => m.text.includes("*answer* completed.")));

      const thread = h.slack!.thread(SLACK_CHANNEL, root);
      const bot = thread.filter((m) => m.user === "bot");
      expect(bot.map((m) => m.text.replace(/\n<[^>]+\|Live progress>/, ""))).toEqual([
        "Starting *answer*... I'll report back when it's done.",
        START_NOTE,
        expect.stringContaining("Routing is deterministic code"),
        "*answer* completed.",
      ]);
      // Every bot message is in the thread the mention rooted.
      for (const m of bot) expect(m.threadTs).toBe(root);

      // Feedback anchors, read back from the DB: the start note and the answer
      // are the run's (dispatch-rule poster).
      const anchor = (ts: string) => h.db.feedback.findAnchor("slack", SLACK_CHANNEL, ts);
      for (const m of [bot[1]!, bot[2]!]) {
        expect(await anchor(m.ts)).toMatchObject({ workflowRunId: run.id, workflowName: "answer" });
      }
      // The ack and the closing line are the dispatcher's replies (the
      // connector's `onBotMessage` hook on YAML, the bridge's `replyPost` on
      // durable): `chat` anchors on the thread's messaging session.
      anchors[twin.engine] = await Promise.all(
        bot.map(async (m) => {
          const a = await anchor(m.ts);
          return a ? `${a.workflowName}${a.messagingSessionId ? "+session" : ""}${a.workflowRunId ? "+run" : ""}` : null;
        }),
      );
      expect(anchors[twin.engine]).toEqual(["chat+session", "answer+run", "answer+run", "chat+session"]);

      await h.recordHistory();
    }, 240_000);
  });
}

/** Each engine's anchor per bot message (workflow name, or null), compared below. */
const anchors: Partial<Record<string, (string | null)[]>> = {};

describe("e2e: answer from Slack twins", () => {
  it("record the same history (Slack transcript included) on both engines", () => expectTwinHistories("slack-answer", ["phase_0"]));
  it("register the same feedback anchors on both engines", () => {
    expect(anchors.durable).toBeDefined();
    expect(anchors.durable).toEqual(anchors.yaml);
  });
});

const IDEA = "explore adding outgoing webhooks to acme/widgets";
const BASELINE = "What we know: no webhook code yet. What's unclear: retries.";
const QUESTION = "I'd add a `WebhookDispatcher` beside `EventBus`. Should deliveries retry? I'd say 3 times.";
const REPLY = "Yes: 3 retries with backoff.";
const SPEC = "Spec written to explore-spec.md: delivery, signing, 3 retries.";
const SPEC_TITLE = "Spec: outgoing webhooks";
const SPEC_BODY = "## Outgoing webhooks\n\nDeliver order events, retry 3 times.\n\n_Source: a Slack thread._";

const need = (prompt: string, ...wants: string[]) => {
  for (const want of wants) if (!prompt.includes(want)) throw new Error(`prompt is missing ${JSON.stringify(want)}`);
};

for (const twin of twins("slack-explore", explore)) {
  describe(`e2e: explore from Slack (${twin.engine})`, () => {
    let h: Harness;
    const scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        slack: { users: USERS },
        env: { EXPLORE_DEFAULT_REPO: "acme/widgets" },
        models: { explore: "explore", architect: "explore-architect", executor: "explore-executor" },
        helperLlm: classifyAs("EXPLORE", "acme/widgets"),
      });
      scripts.push(
        registerScript("explore", [{ text: BASELINE, usage, expect: (ctx) => need(ctx.prompt, IDEA) }]),
        registerScript("explore", [
          { text: QUESTION, usage, expect: (ctx) => need(ctx.prompt, BASELINE, "This is iteration 1 of", "no questions answered yet") },
        ]),
        registerScript("explore", [
          {
            text: "Got it.\nREADY",
            usage,
            expect: (ctx) => {
              need(ctx.prompt, "This is iteration 2 of", REPLY, '"sender":"alice"');
              if (ctx.prompt.includes("no questions answered yet")) throw new Error("round 2 lost the Q&A");
            },
          },
        ]),
        registerScript("explore-architect", [{ text: SPEC, usage, expect: (ctx) => need(ctx.prompt, "## Full Q&A transcript", REPLY) }]),
        registerScript("explore-executor", [
          // The prompt sends a Slack run's spec to `EXPLORE_DEFAULT_REPO`, read
          // from the agent's own environment.
          { toolCalls: [{ name: "bash", args: { command: "echo DEST=$EXPLORE_DEFAULT_REPO" } }], usage, expect: (ctx) => need(ctx.prompt, "EXPLORE_DEFAULT_REPO") },
          {
            toolCalls: [{ name: "github_create_issue", args: { owner: h.owner, repo: h.repo, title: SPEC_TITLE, body: SPEC_BODY } }],
            usage,
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("DEST=acme/widgets")) {
                throw new Error(`EXPLORE_DEFAULT_REPO is not in the agent's env: ${JSON.stringify(ctx.toolResults).slice(0, 500)}`);
              }
            },
          },
          { text: "**Spec published:** https://github.com/acme/widgets/issues/1", usage },
        ]),
      );
    }, 120_000);

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("checklist in the thread, parks on the reply gate across a restart, takes a plain thread reply, publishes a new issue", async () => {
      const { event, ts: root } = h.slack!.userMessage({ user: USER, text: IDEA, mention: true });
      expect(await h.deliverSlackEvent(event)).toBe(200);
      const thread = () => h.slack!.thread(SLACK_CHANNEL, root);

      // Paused, and the question posted beside the checklist.
      const parked = await h.waitForRun(
        (runs) =>
          thread().some((m) => m.user === "bot" && m.text.includes("Should deliveries retry"))
            ? runs.find((r) => r.workflowName === "explore" && r.status === "paused")
            : undefined,
        { label: "explore to park on its reply gate" },
      );
      expect(parked.engine ?? "yaml").toBe(twin.engine);
      expect(parked.triggerId).toBe(`slack:T0E2E:${SLACK_CHANNEL}:${root}`);

      await h.restartServer();

      // A plain reply in the thread: no mention, routed by the reply gate.
      const reply = h.slack!.userMessage({ user: USER, text: REPLY, threadTs: root });
      expect(await h.deliverSlackEvent(reply.event)).toBe(200);

      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["succeeded", "failed"].includes(r.status)),
        { label: "explore to finish" },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const sc of scripts) sc.assertConsumed();

      // The spec, as a new issue in EXPLORE_DEFAULT_REPO.
      const created = h.github.calls.filter((c) => c.method === "POST" && c.path === `/repos/${h.fullName}/issues`);
      expect(created).toHaveLength(1);
      expect(created[0]!.body).toMatchObject({ title: SPEC_TITLE, body: SPEC_BODY });

      // Wait for the run's last Slack messages before reading the thread.
      await until(h, "the publish result in the thread", () => thread().some((m) => m.text.includes("Spec published")));
      // The closing line is the LAST message: on YAML the resume that finished the
      // run posts it after the row is already `succeeded`, so wait for it too.
      await until(h, "the closing line in the thread", () => thread().some((m) => m.text === "*explore* completed."));
      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "socratic_iter_1", status: "approved" }]);
      // The checklist: one message, edited in place, its steps all done.
      const checklist = thread().filter((m) => m.user === "bot" && m.text.includes("Socratic questioning"));
      expect(checklist).toHaveLength(1);
      expect(checklist[0]!.edits.length).toBeGreaterThan(0);
      expect(checklist[0]!.text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replace(/ — .*$/, ""))).toEqual([
        "- ✅ *Read existing context*",
        "- ✅ *Socratic questioning*",
        "- ✅ *Synthesize spec*",
        "- ✅ *Publish spec*",
      ]);
      // The completion ping, then the closing line, both after the reply.
      const bot = thread().filter((m) => m.user === "bot").map((m) => m.text);
      expect(bot.slice(-2)).toEqual(["✅ *explore complete*.", "*explore* completed."]);
    }, 240_000);
  });
}

describe("e2e: explore from Slack twins", () => {
  // `phase_0` and the folded repeats as in the GitHub explore twin. The one
  // accepted Slack difference is that twin's too: the YAML resume re-walks
  // `read_context` and re-runs its `on_start` before the dedup skip, so the
  // checklist line keeps that note instead of the step's own done note.
  it("record the same history (Slack transcript included) on both engines", () =>
    expectTwinHistories("slack-explore", ["phase_0"], {
      foldRepeatedPhases: true,
      slackText: (t) => t.replace(/(Read existing context\*) — [^\n]*/, "$1 — <detail>"),
    }));
});

/**
 * The classifier for the build scenarios, by what was said: `build
 * owner/repo#N` → BUILD, `approve` → APPROVE, `reject <reason>` → REJECT.
 */
function classifySlackBuild(req: { system: string; user: string }): string {
  if (/INJECTION:/.test(req.system)) return defaultHelperReply(req);
  const said = req.user.replace(/^Classify this comment:\s*/, "").replace(/<@[A-Z0-9]+>\s*/g, "").trim();
  const build = said.match(/^build ([\w.-]+\/[\w.-]+)#(\d+)/);
  if (build) return `INTENT: BUILD\nREPO: ${build[1]}\nISSUE: ${build[2]}\nREASON: NONE`;
  const reject = said.match(/^reject\s*(.*)$/);
  if (reject) return `INTENT: REJECT\nREPO: NONE\nISSUE: NONE\nREASON: ${reject[1] || "NONE"}`;
  if (/^approve\b/.test(said)) return "INTENT: APPROVE\nREPO: NONE\nISSUE: NONE\nREASON: NONE";
  return "INTENT: CHAT\nREPO: NONE\nISSUE: NONE\nREASON: NONE";
}

/** A `build` twin harness: the build fixtures, `post_architect` gated, Slack on. */
async function startSlackBuild(twin: Twin): Promise<{ h: Harness; scripts: ScriptHandle[] }> {
  const h = await startHarness({
    ...twin.options,
    slack: { users: USERS },
    files: FILES,
    github: { issues: [BUILD_ISSUE], existingLabels: LABELS },
    config: { ...twin.options.config, approval: { post_architect: true, post_reviewer: false } },
    helperLlm: classifySlackBuild,
  });
  return { h, scripts: registerBuildScripts(h, { fixCycle: false }) };
}

/**
 * `build owner/repo#N` @mentioned in a channel (the real Slack route), up to
 * the run parked at `post_architect` with its approval note, buttons and all,
 * in the thread.
 */
async function slackBuildToGate(h: Harness, engine: string) {
  const { event, ts: root } = h.slack!.userMessage({ user: USER, text: `build ${h.fullName}#${BUILD_ISSUE.number}`, mention: true });
  expect(await h.deliverSlackEvent(event)).toBe(200);
  const thread = () => h.slack!.thread(SLACK_CHANNEL, root);
  const withButtons = () => thread().find((m) => (m.blocks ?? []).some((b) => (b as { type?: string }).type === "actions"));
  const parked = await h.waitForRun(
    (runs) => (withButtons() ? runs.find((r) => r.workflowName === "build" && r.status === "paused") : undefined),
    { label: "build to park at post_architect with the Slack buttons", timeoutMs: 180_000 },
  );
  expect(parked.engine ?? "yaml").toBe(engine);
  // The subject is the issue (#501 §10); the thread is the requester.
  expect(parked.triggerId).toBe(`${h.fullName}#${BUILD_ISSUE.number}`);
  expect(parked.context).toMatchObject({ channelId: SLACK_CHANNEL, threadId: root });
  const note = withButtons()!;
  expect(note.text).toContain("Architect analysis complete");
  const buttons = (note.blocks ?? [])
    .filter((b) => (b as { type?: string }).type === "actions")
    .flatMap((b) => ((b as { elements?: { action_id?: string; value?: string }[] }).elements ?? []));
  expect(buttons.map((b) => [b.action_id, b.value])).toEqual([
    ["approval_approve", parked.id],
    ["approval_reject", parked.id],
  ]);
  const bot = () => thread().filter((m) => m.user === "bot").map((m) => m.text);
  // The dispatcher's start ack, and nothing claiming the parked build is done.
  expect(bot()[0]).toBe(`Starting build cycle for ${h.fullName}#${BUILD_ISSUE.number}...`);
  expect(bot()).not.toContain("Build cycle complete.");
  return { root, thread, bot, note, parked };
}

/** The approved run goes on to the PR; its last Slack message, per engine. */
async function expectBuildFinishes(h: Harness, engine: string, scripts: ScriptHandle[], parkedId: string, bot: () => string[]) {
  const done = await h.waitForRun(
    (runs) => runs.find((r) => r.id === parkedId && ["failed", "succeeded"].includes(r.status)),
    { label: "build to finish after the approval", timeoutMs: 240_000 },
  );
  expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
  for (const sc of scripts) sc.assertConsumed();
  const prs = h.github.pulls();
  expect(prs).toHaveLength(1);
  expect(prs[0]!.head.ref).toBe(BRANCH);
  expect((await h.db.approvals.listForWorkflow(parkedId)).map((a) => [a.gate, a.status, a.respondedBy])).toEqual([
    ["post_architect", "approved", "alice"],
  ]);
  expect(bot()).toContain("Approved by alice. Resuming `build`...");
  // The durable run's Slack checklist pings, then the closing line goes to the
  // requester. A resumed YAML run re-attaches no Slack checklist and its
  // closing line was owed by the first dispatch (which ended at the gate).
  if (engine === "durable") await until(h, "the closing line in the thread", () => bot().at(-1) === "*build* completed.");
}

for (const twin of twins("slack-build", build)) {
  describe(`e2e: build started from Slack, approved by a button (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      ({ h, scripts } = await startSlackBuild(twin));
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("`build owner/repo#N` in a thread parks with Approve/Reject buttons there; a signed Approve click resumes it to the PR", async () => {
      const { thread, bot, note, parked } = await slackBuildToGate(h, twin.engine);
      expect(scripts.flatMap((sc) => sc.failures.map((f) => f.message))).toEqual([]);

      // Click Approve: Slack's signed, form-encoded `payload=` POST.
      const status = await h.deliverSlackInteraction(h.slack!.clickPayload({ ts: note.ts, actionId: "approval_approve", user: USER }));
      expect(status).toBe(200);
      await expectBuildFinishes(h, twin.engine, scripts, parked.id, bot);

      // The buttons are gone: the note rewritten to its resolved state.
      expect(note.edits).toHaveLength(1);
      expect(note.blocks?.some((b) => (b as { type?: string }).type === "actions")).toBe(false);
      expect(note.text).toBe("✅ Approved by alice");

      // The issue (the subject) gets the run's plain messages, so on both
      // engines its checklist follows the run to the PR.
      await until(h, "the issue checklist's PR link", () => !!h.github.commentsOn(BUILD_ISSUE.number)[0]?.includes("[PR #1]"));

      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "post_architect", status: "approved" }]);
      const checklistLines = (t: string) => t.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replace(/ — .*$/, ""));
      const slackChecklist = thread().find((m) => m.user === "bot" && m.text.includes("Guardrails · setup"))!;
      if (twin.engine === "durable") {
        // The Slack checklist kept across the resume and edited to the end.
        expect(checklistLines(slackChecklist.text)).toEqual([
          "- ✅ *Guardrails · setup*",
          "- ✅ *Guardrails · full test suite*",
          "- ✅ *Architect*",
          "- ✅ *Executor*",
          "- ✅ *Reviewer*",
          "- ✅ *PR*",
        ]);
      } else {
        // The YAML resume rules (`notify/transport-for.ts`): a resumed run
        // re-attaches no Slack checklist, so it stays at the gate.
        expect(checklistLines(slackChecklist.text)).toContain("- ⏸️ *Architect*");
      }
    }, 600_000);
  });
}

for (const twin of twins("slack-build-approve-text", build)) {
  describe(`e2e: build started from Slack, approved by a text \`approve\` (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      ({ h, scripts } = await startSlackBuild(twin));
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("a plain `approve` reply in the thread resolves the gate and the run goes to the PR", async () => {
      const { root, bot, note, parked } = await slackBuildToGate(h, twin.engine);
      const reply = h.slack!.userMessage({ user: USER, text: "approve", threadTs: root });
      expect(await h.deliverSlackEvent(reply.event)).toBe(200);
      await expectBuildFinishes(h, twin.engine, scripts, parked.id, bot);
      expect(bot()).not.toContain("No pending approval found.");
      // A text approval leaves the note's buttons (only a click rewrites it);
      // a late click answers "No pending approval found."
      expect(note.edits).toHaveLength(0);
      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "post_architect", status: "approved" }]);
    }, 600_000);
  });
}

for (const twin of twins("slack-build-reject-text", build)) {
  describe(`e2e: build started from Slack, rejected by a text \`reject\` (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      ({ h, scripts } = await startSlackBuild(twin));
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("an @mentioned `reject <reason>` in the thread rejects the gate and the run fails there", async () => {
      const { root, bot, parked } = await slackBuildToGate(h, twin.engine);
      const reply = h.slack!.userMessage({ user: USER, text: "reject the plan is too broad", threadTs: root, mention: true });
      expect(await h.deliverSlackEvent(reply.event)).toBe(200);
      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["failed", "succeeded"].includes(r.status)),
        { label: "build to end after the rejection", timeoutMs: 120_000 },
      );
      expect(done.status).toBe("failed");
      // Only the turns before the gate ran.
      scripts[0]!.assertConsumed();
      scripts[1]!.assertConsumed();
      expect(h.github.pulls()).toHaveLength(0);
      expect((await h.db.approvals.listForWorkflow(parked.id)).map((a) => [a.status, a.respondedBy, a.response])).toEqual([
        ["rejected", "alice", "the plan is too broad"],
      ]);
      await until(h, "the rejection reply", () => bot().some((t) => t.startsWith("Rejected by alice.")));
      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "post_architect", status: "rejected" }]);
    }, 600_000);
  });
}

/** The thread (and its recorded conversation) up to the reply to the decision. */
type SlackThread = NonNullable<History["slack"]>[number];
const DECISION = /^(assistant: )?(Approved|Rejected) by alice\./;
const through = <T,>(items: T[], text: (i: T) => string) => items.slice(0, items.findIndex((i) => DECISION.test(text(i))) + 1 || undefined);
const throughDecision = (t: SlackThread): SlackThread => ({
  ...t,
  messages: through(t.messages, (m) => m.text).map((m) =>
    m.text.includes("Guardrails · setup") ? { ...m, text: m.text.slice(0, m.text.indexOf("- ✅ *Guardrails · setup*")) } : m,
  ),
  // A button's reply is not recorded in the conversation, so there the cut
  // finds nothing: drop the durable run's closing line (owed to the requester
  // when it finishes; a resumed YAML run has no dispatch left to post it).
  ...(t.conversation
    ? { conversation: through(t.conversation, (c) => c).filter((c) => !/^assistant: \*build\* (completed|failed)/.test(c)) }
    : {}),
});

describe("e2e: build started from Slack twins", () => {
  // The accepted difference is the YAML resume rule: everything after the
  // decision's reply in the thread, and the checklist's text past the gate.
  // The thread up to that reply, the runs and the GitHub writes must match.
  for (const scenario of ["slack-build", "slack-build-approve-text", "slack-build-reject-text"]) {
    it(`${scenario}: the same history (the Slack thread up to the decision's reply) on both engines`, () =>
      expectTwinHistories(scenario, ["phase_0"], {
        foldRepeatedPhases: true,
        foldRepeatedLabelMoves: true,
        slackThread: throughDecision,
      }));
  }
});
