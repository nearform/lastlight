/**
 * Scenario b — the autonomous build cycle, with the `post_architect` approval
 * gate ON and a server restart while the run is parked at it.
 *
 *   issues.labeled `ready-for-agent` → router (autonomy stage) → build dispatch
 *   gate → build: context → guardrails → guardrails_gate (the harness runs the
 *   repo's real `node --test`) → architect → PAUSE (post_architect)
 *   → restartServer() → approve via the admin API → executor → reviewer
 *   (REQUEST_CHANGES) → fix → re-review (APPROVED) → pr → PR in FakeGitHub.
 *
 * On the durable `build` port (the YAML twin went with #435 Phase 3). The
 * restart also LOOSENS the autonomy stage's gates (`post_architect` off): a
 * setting that only loosened leaves a parked run on what it stored, so it
 * still waits for its approval and is admitted on resume (a TIGHTENED setting
 * would cancel it: `tests/workflows/run-settings.test.ts`). While the run is parked, the label is re-delivered: the build gate
 * finds the live row and skips it as `run-in-flight`.
 *
 * A second scenario, `build-blocked`: guardrails says BLOCKED, the run stops
 * there with every later step skipped, and the on_blocked note (where the
 * guardrails report is) goes out beside the checklist.
 *
 * Every agent does real work in the sandbox checkout (edit/write tools) and
 * publishes it the way production does, with `github_publish`: FakeGitHub
 * builds each commit in the bare remote the harness rewrote
 * `https://github.com/` onto, and the tool fetches it back. So the assertions
 * read the remote's history, not the scripts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { BOT_NAME, defaultHelperReply, startHarness, type Harness, type HelperLlmResponder } from "./harness.js";
import { issueComment, issueLabeled } from "./payloads.js";
import { BRANCH, DIR, FILES, ISSUE, LABELS, registerBuildScripts, usage } from "./build-fixtures.js";
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import { definition, GUARDRAILS_BLOCKED, GUARDRAILS_MESSAGES } from "#workflows/build.js";
import { twins } from "./twins.js";

/** The architect gate is the one under test; the reviewer gate would park the fix loop a second time. */
const AUTONOMY = { repos: ["acme/widgets"], stages: { build: { gates: { post_architect: true, post_reviewer: false } } } };

/** A `build` comment classifies BUILD; the rest as the harness's default. */
const helperLlm: HelperLlmResponder = (req) =>
  !/INJECTION:/.test(req.system) && /\bbuild\b/.test(req.user) ? "INTENT: BUILD\nREPO: NONE\nISSUE: NONE\nREASON: NONE" : defaultHelperReply(req);

for (const twin of twins("build", definition)) {
/** `GET /admin/api/workflow-runs/:id/graph`, as far as the scenario reads it. */
interface RunGraphAnswer {
  engine: string;
  version?: string;
  graph: { workflows: { name: string }[] } | null;
  attempts: { stepName: string; recordedName: string }[];
  run?: { status: string };
}

describe(`e2e: build (${twin.engine}: post_architect gate, restart, fix cycle)`, () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      ...twin.options,
      files: FILES,
      github: { issues: [ISSUE], existingLabels: LABELS },
      config: { ...twin.options.config, autonomy: AUTONOMY },
      helperLlm,
    });
    scripts.push(...registerBuildScripts(h));
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("parks at post_architect, survives a restart, resumes on admin approval and opens the PR", async () => {
    const res = await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    expect(res.status).toBe(202);

    const parked = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "build" && ["paused", "failed", "succeeded"].includes(r.status)),
      { label: "build to park at post_architect", timeoutMs: 180_000 },
    );
    // Before the status: a failed scripted turn is what explains a failed run.
    expect(scripts.flatMap((s) => s.failures.map((f) => f.message))).toEqual([]);
    expect(parked.status, JSON.stringify({ error: parked.context?.error, phase: parked.currentPhase })).toBe("paused");
    expect(parked.engine ?? "yaml").toBe(twin.engine);
    // The build gate's marks, on the row.
    expect(parked.context).toMatchObject({ _stage: "build", _autonomous: true, _autonomyGates: AUTONOMY.stages.build.gates });

    // The architect pushed its plan before the gate.
    expect(h.git(["ls-tree", "-r", "--name-only", BRANCH], h.remoteDir)).toContain(`${DIR}/architect-plan.md`);

    // A re-delivered label meets the live row: the build gate skips it.
    const gatesBefore = h.issueGates.length;
    await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    await h.waitForRun((runs) => (h.issueGates.length > gatesBefore ? runs[0] : undefined), { label: "the re-delivered label to cross the build gate" });
    expect(h.issueGates.at(-1)).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^run-in-flight/) });

    // A maintainer's `build` comment on the issue meets it too (#633): answered, and no second
    // build, which would delete this one's checkout while it waits at the gate.
    const busy = "A build is already in progress on this issue: follow it above. I can start another once it's done.";
    await h.deliverWebhook(
      "issue_comment",
      issueComment({ owner: h.owner, repo: h.repo }, ISSUE, { body: `@${BOT_NAME} build this` }),
    );
    await h.waitForRun((runs) => (h.github.commentsOn(ISSUE.number).some((c) => c.includes(busy)) ? runs[0] : undefined), {
      label: "the busy reply to the second build request",
    });
    expect((await h.runs()).filter((r) => r.workflowName === "build").map((r) => r.id)).toEqual([parked.id]);

    // Config now drops the architect gate: a loosening, so the parked run keeps
    // its stored gates and is not cancelled when it resumes.
    await h.restartServer({ config: { autonomy: { stages: { build: { gates: { post_architect: false } } } } } });
    // Boot recovery leaves a paused run paused.
    expect((await h.db.runs.getRun(parked.id))?.status).toBe("paused");

    const pending = await h.admin.approvals();
    expect(pending.map((a) => a.gate)).toEqual(["post_architect"]);

    // The dashboard's run graph (#435 Phase 3, slice 3): the build graph at the
    // run's version, its steps named as graph nodes, parked on the gate.
    const parkedGraph = (await h.admin.get(`/workflow-runs/${parked.id}/graph`)) as RunGraphAnswer;
    expect(parkedGraph).toMatchObject({ engine: "durable", version: "1", run: { status: "sleeping" } });
    expect(parkedGraph.graph?.workflows[0]?.name).toBe("build");
    const parkedSteps = parkedGraph.attempts.map((a) => a.stepName);
    expect(parkedSteps).toEqual(expect.arrayContaining(["guardrails", "guardrails_gate", "architect", "approval:post_architect"]));
    expect(parkedSteps).not.toContain("approval:post_architect:request");
    expect(parkedSteps).not.toContain("executor");
    const answer = await h.admin.respond(pending[0]!.id, "approved");
    expect(answer.status).toBe("approved");

    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.id === parked.id && ["failed", "succeeded"].includes(r.status)),
      { label: "build to finish after approval", timeoutMs: 240_000 },
    );
    expect(done.status).toBe("succeeded");
    for (const s of scripts) s.assertConsumed();
    // The finished run's graph carries the fix loop's own step names.
    const doneGraph = (await h.admin.get(`/workflow-runs/${parked.id}/graph`)) as RunGraphAnswer;
    expect(doneGraph.run?.status).toBe("completed");
    expect(doneGraph.attempts.map((a) => a.stepName)).toEqual(
      expect.arrayContaining(["executor", "reviewer", "reviewer_fix_1", "reviewer_recheck_1", "pr"]),
    );
    // The checklist's last edit (the PR link on the PR row) can land just after
    // the row flips: wait for it before reading the comment.
    // So can the stage observer's label move (it follows the terminal
    // transition): wait for both before reading the comment or the history.
    await h.waitForRun(
      (runs) =>
        h.github.commentsOn(ISSUE.number)[0]?.includes("[PR #1]") &&
        h.github.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/labels/agent-building"))
          ? runs[0]
          : undefined,
      { label: "the checklist's PR link and the label move" },
    );
    // The checklist: the fix and re-review rows the loop inserts sit above
    // PR, and the steps before the gate keep their own done notes (a durable
    // run replays and never walks them again).
    const checklist = h.github.commentsOn(ISSUE.number)[0]!;
    expect(checklist).toMatch(/\*\*Reviewer\*\*[^\n]*\n- [^\n]*\*\*Fix \(cycle 1\)\*\*[^\n]*\n- [^\n]*\*\*Reviewer \(cycle 2\)\*\*[^\n]*\n- [^\n]*\*\*PR\*\*/);
    const line = (label: string) => checklist.split("\n").find((l) => l.includes(`**${label}**`))!;
    expect(line("Guardrails · setup")).toContain("— Setup verified");
    expect(line("Guardrails · full test suite")).toContain("— READY — full test suite passed");

    // Real git work: the branch on the remote carries the implementation, the
    // fix and every phase's artifacts, each one a commit GitHub built through
    // `github_publish` (committer GitHub, author the App) — none pushed by git.
    const log = h.git(["log", "--reverse", "--format=%s|%an|%cn", `main..${BRANCH}`], h.remoteDir).split("\n");
    const by = `|${BOT_NAME}[bot]|GitHub`;
    expect(log).toEqual([
      `docs: guardrails check for #${ISSUE.number}${by}`,
      `docs: architect plan for #${ISSUE.number}${by}`,
      `feat: implement #${ISSUE.number}${by}`,
      `review: verdict for #${ISSUE.number}${by}`,
      `fix: address review feedback for #${ISSUE.number} (cycle 1)${by}`,
      `review: re-review after fix cycle 1 for #${ISSUE.number}${by}`,
    ]);
    expect(h.git(["show", `${BRANCH}:src/math.js`], h.remoteDir)).toContain("/** Multiply two numbers. */");

    const prs = h.github.pulls();
    expect(prs).toHaveLength(1);
    expect(prs[0]!.head.ref).toBe(BRANCH);
    expect(prs[0]!.body).toContain(`Closes #${ISSUE.number}`);

    const history = await h.recordHistory();
    expect(history.runs.filter((r) => r.workflow === "build")).toHaveLength(1);
    const build = history.runs.find((r) => r.workflow === "build")!;
    expect(build.approvals).toEqual([{ gate: "post_architect", status: "approved" }]);
    expect(build.executions.map((e) => e.skill)).toEqual(
      expect.arrayContaining(["build:architect", "build:executor", "build:pr"]),
    );
  }, 600_000);
});

describe(`e2e: build-blocked (${twin.engine}: guardrails BLOCKED)`, () => {
  let h: Harness;
  let script: ScriptHandle;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "build-blocked",
      files: FILES,
      github: { issues: [ISSUE], existingLabels: LABELS },
      config: { ...twin.options.config, autonomy: AUTONOMY },
    });
    script = registerScript("guardrails", [{ text: "No test runner configured.\nBLOCKED", usage: usage(1000, 20) }]);
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("stops at guardrails: the step blocked, its row failed, every later step skipped, no other turn", async () => {
    await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "build" && ["failed", "succeeded"].includes(r.status)),
      { label: "build to stop at guardrails", timeoutMs: 120_000 },
    );
    expect(done.status).toBe("failed");
    expect(done.engine ?? "yaml").toBe(twin.engine);
    script.assertConsumed();
    // The run row turns `failed` the moment the rule fires; the scheduler then
    // records the cascade (each later step skipped) and the stage observer
    // moves the label. Wait for both before reading the history.
    const skippedRows = (body = "") => body.split("\n").filter((l) => l.startsWith("- ➖")).length;
    await h.waitForRun(
      (runs) =>
        skippedRows(h.github.commentsOn(ISSUE.number)[0]) === 5 &&
        h.github.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/labels/agent-building"))
          ? runs[0]
          : undefined,
      { label: "the BLOCKED cascade and the label move" },
    );
    const checklist = h.github.commentsOn(ISSUE.number)[0]!;
    expect(checklist).toContain(GUARDRAILS_BLOCKED.message);
    // The on_blocked note beside the checklist, rendered over the run's vars.
    const comments = h.github.commentsOn(ISSUE.number);
    expect(comments).toHaveLength(2);
    expect(comments[1]).toBe(renderTemplate(GUARDRAILS_MESSAGES.onBlocked, { branch: BRANCH, issueDir: DIR } as unknown as TemplateContext));
    const history = await h.recordHistory();
    expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["build:guardrails"]);
  }, 240_000);
});

describe(`e2e: build-auto-merge (${twin.engine}: an on_merge: auto stage, the review approved, #659)`, () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      scenario: "build-auto-merge",
      files: FILES,
      github: { issues: [ISSUE], existingLabels: LABELS },
      config: {
        ...twin.options.config,
        autonomy: { repos: ["acme/widgets"], stages: { build: { on_merge: "auto", gates: { post_architect: false, post_reviewer: false } } } },
      },
    });
    scripts.push(...registerBuildScripts(h, { fixCycle: false }));
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("the harness arms auto-merge (squash) on the approved PR; the pr turn never touched it", async () => {
    await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "build" && ["failed", "succeeded", "paused"].includes(r.status)),
      { label: "build to finish", timeoutMs: 180_000 },
    );
    expect(scripts.flatMap((s) => s.failures.map((f) => f.message))).toEqual([]);
    expect(done.status, JSON.stringify(done.context?.error)).toBe("succeeded");
    for (const s of scripts) s.assertConsumed();
    const [pr] = h.github.pulls();
    expect(h.github.autoMergeOf(pr!.number)?.method).toBe("squash");
    // No "not enabled" comment on an approved PR.
    expect(h.github.commentsOn(pr!.number).some((c) => c.includes("Auto-merge"))).toBe(false);
    await h.recordHistory();
  }, 240_000);
});

describe(`e2e: build-publish-failed (${twin.engine}: a failed github_publish fails the step, #634)`, () => {
  let h: Harness;
  let script: ScriptHandle;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "build-publish-failed",
      files: FILES,
      github: { issues: [ISSUE], existingLabels: LABELS },
      config: { ...twin.options.config, autonomy: AUTONOMY },
    });
    // The publish is refused (a bot-owned branch, refused before any request),
    // and the agent says so in an otherwise ordinary answer, as on #634's run.
    script = registerScript("guardrails", [
      {
        toolCalls: [
          { name: "bash", args: { command: `mkdir -p ${DIR} && printf '# Guardrails report\\n' > ${DIR}/guardrails-report.md` } },
        ],
        usage: usage(1000, 40),
      },
      {
        toolCalls: [
          {
            name: "github_publish",
            args: { owner: h.owner, repo: h.repo, message: "docs: guardrails check", branch: "dependabot/npm/x", include: [".lastlight"] },
          },
        ],
        usage: usage(1100, 30),
      },
      { text: "GATE_PENDING — gate written, but I couldn't publish the .lastlight/ files.", usage: usage(1200, 20) },
    ]);
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("fails at guardrails naming the publish error: no gate, no architect, nothing parked, nothing on the branch", async () => {
    await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "build" && ["failed", "succeeded", "paused"].includes(r.status)),
      { label: "build to stop at guardrails", timeoutMs: 120_000 },
    );
    expect(done.status).toBe("failed");
    script.assertConsumed();
    const skippedRows = (body = "") => body.split("\n").filter((l) => l.startsWith("- ➖")).length;
    await h.waitForRun((runs) => (skippedRows(h.github.commentsOn(ISSUE.number)[0]) === 5 ? runs[0] : undefined), {
      label: "the later steps skipped",
    });
    const history = await h.recordHistory();
    const [guardrails, ...rest] = history.runs[0]!.executions;
    expect(rest).toEqual([]);
    expect(guardrails).toMatchObject({ skill: "build:guardrails", success: false });
    // The step's row names the tool and GitHub's refusal, not the agent's account.
    const [row] = await h.db.executions.recentExecutions("build:guardrails", 1);
    expect(row?.error).toMatch(/^Tool `github_publish` failed, and wasn't retried successfully: .*dependabot/);
    expect(h.github.calls.some((c) => c.path.includes("graphql"))).toBe(false);
  }, 240_000);
});
}
