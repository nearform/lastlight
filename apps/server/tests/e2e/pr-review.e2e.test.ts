/**
 * Scenario c — pr-review on `pull_request.opened`, then a re-review on
 * `synchronize`.
 *
 *   opened → router → PR dispatch gate (trigger: eager) → pr-review: review
 *   (writes findings.json) → post-review posts ONE formal review with an
 *   inline comment anchored to the diff → contributor pushes a fix →
 *   synchronize → triage (REVIEW_DEPTH: light) → light review (no findings)
 *   → post-review posts the re-review.
 *
 * What "resolves the earlier threads" means on this engine: with the default
 * `review.analysis.enabled: false`, Last Light never resolves a review thread
 * itself (resolution is GraphQL-only and nothing calls it) and keeps no review
 * ledger (the ledger rides the analysis boundary). The re-review's answer to
 * an earlier finding is the light pass — it reads only the delta since the
 * prior review's SHA — and a review whose verdict moves. Those are what this
 * scenario pins, on both engines (#435 slice 13a: the durable port with
 * `review.analysis` off), and the two histories must match.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { startHarness, type Harness } from "./harness.js";
import { pullRequest } from "./payloads.js";
import { expectTwinHistories, twins } from "./twins.js";
import { definition } from "#src/workflows/durable/workflows/pr-review.js";

const PR = 3;
const HEAD = "feature/divide";
const TITLE = "Add a divide helper";

const FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.0.0", type: "module" }, null, 2) + "\n",
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
};
const DIVIDE_BUGGY = FILES["src/math.js"] + "\nexport function divide(a, b) {\n  return a / b;\n}\n";
const DIVIDE_FIXED =
  FILES["src/math.js"] +
  '\nexport function divide(a, b) {\n  if (b === 0) throw new RangeError("divide by zero");\n  return a / b;\n}\n';

const usage = (input: number, output: number) => ({ input, output });

/** Poll `pick` until it returns a value (state, not timing), or throw after `timeoutMs`. */
async function until<T>(pick: () => T | undefined, label: string, timeoutMs = 30_000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; ; ) {
    const hit = pick();
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

for (const twin of twins("pr-review", definition)) describe(`e2e: pr-review (inline review, then a light re-review on synchronize) (${twin.engine})`, () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      ...twin.options,
      files: FILES,
      github: {
        pulls: [
          {
            number: PR,
            title: TITLE,
            body: "Adds `divide(a, b)`.",
            base_ref: "main",
            head_ref: HEAD,
            base_commit: "0000000",
            head_commit: "0000000",
            user: "contributor",
          },
        ],
      },
      // Review on the event itself: after-checks would wait for CI to settle,
      // which the fake has no CI for.
      config: { ...twin.options.config, review: { trigger: "eager" } },
    });

    scripts.push(
      registerScript(
        "review",
        [
          {
            toolCalls: [{ name: "bash", args: { command: "git diff origin/main...HEAD" } }],
            usage: usage(4000, 40),
            expect: (ctx) => {
              if (!ctx.prompt.includes(`prNumber: ${PR}`)) throw new Error("review prompt lacks the PR context");
            },
          },
          {
            toolCalls: [
              {
                name: "write",
                args: {
                  path: ".lastlight/pr-review/findings.json",
                  content: JSON.stringify(
                    {
                      skip: false,
                      summary: "Adds divide(); it returns Infinity for a zero divisor.",
                      event: "REQUEST_CHANGES",
                      findings: [
                        {
                          path: "src/math.js",
                          existingCode: "  return a / b;",
                          line: 6,
                          severity: "Important",
                          title: "divide(x, 0) returns Infinity",
                          body: "A zero divisor silently yields Infinity (or NaN for 0/0), which callers then persist as a number.",
                        },
                      ],
                    },
                    null,
                    2,
                  ),
                },
              },
            ],
            usage: usage(4500, 300),
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("return a / b")) throw new Error("the diff did not reach the reviewer");
            },
          },
          { text: "Wrote .lastlight/pr-review/findings.json with one finding.", usage: usage(4600, 20) },
        ],
        { match: "Use the **pr-review** skill" },
      ),
      registerScript("review-triage", [
        {
          toolCalls: [{ name: "bash", args: { command: "git log --oneline -3" } }],
          usage: usage(1500, 20),
        },
        { text: "The delta is a two-line guard addressing the prior finding.\n\nREVIEW_DEPTH: light", usage: usage(1600, 20) },
      ]),
      registerScript(
        "review",
        [
          {
            toolCalls: [{ name: "bash", args: { command: "git diff HEAD~1...HEAD" } }],
            usage: usage(3000, 40),
          },
          {
            toolCalls: [
              {
                name: "write",
                args: {
                  path: ".lastlight/pr-review/findings.json",
                  content: JSON.stringify({
                    skip: false,
                    summary: "divide() now rejects a zero divisor; nothing else to raise.",
                    event: "APPROVE",
                    findings: [],
                  }),
                },
              },
            ],
            usage: usage(3200, 80),
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("divide by zero")) throw new Error("re-review did not see the fix");
            },
          },
          { text: "No findings.", usage: usage(3300, 10) },
        ],
        { match: "You have already reviewed this pull request" },
      ),
    );
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("posts an inline review, then re-reviews the fix as a light pass", async () => {
    const r = { owner: h.owner, repo: h.repo };
    const base = h.mainSha();

    // Round 1: the contributor opens the PR.
    const head1 = h.pushCommit(HEAD, { "src/math.js": DIVIDE_BUGGY }, "feat: divide");
    h.setPullRef(PR, head1);
    h.github.setHead(PR, head1);
    h.github.setPullFiles(PR, h.diffFiles(base, head1));
    const opened = await h.deliverWebhook(
      "pull_request",
      pullRequest(r, "opened", { number: PR, title: TITLE, body: "Adds `divide(a, b)`.", headRef: HEAD, headSha: head1, baseSha: base }),
    );
    expect(opened.status).toBe(202);
    const first = await h.waitForRun(
      (runs) => runs.find((x) => x.workflowName === "pr-review" && ["failed", "succeeded"].includes(x.status)),
      { label: "first pr-review", timeoutMs: 180_000 },
    );
    expect(first.status).toBe("succeeded");
    expect(first.engine ?? "yaml").toBe(twin.engine);

    const reviews1 = h.github.submittedReviews(PR, { all: true });
    expect(reviews1).toHaveLength(1);
    expect(reviews1[0]!.commitId).toBe(head1);
    expect(reviews1[0]!.comments.map((c) => c.path)).toEqual(["src/math.js"]);
    expect(reviews1[0]!.comments[0]!.body).toContain("divide(x, 0) returns Infinity");

    // Round 2: the contributor pushes a fix.
    const head2 = h.pushCommit(HEAD, { "src/math.js": DIVIDE_FIXED }, "fix: reject a zero divisor");
    h.setPullRef(PR, head2);
    h.github.setHead(PR, head2);
    h.github.setPullFiles(PR, h.diffFiles(base, head2));
    const sync = await h.deliverWebhook(
      "pull_request",
      pullRequest(r, "synchronize", { number: PR, title: TITLE, body: "Adds `divide(a, b)`.", headRef: HEAD, headSha: head2, baseSha: base }, { before: head1, after: head2 }),
    );
    expect(sync.status).toBe(202);
    const second = await h.waitForRun(
      (runs) => runs.find((x) => x.workflowName === "pr-review" && x.id !== first.id && ["failed", "succeeded"].includes(x.status)),
      { label: "re-review", timeoutMs: 180_000 },
    );
    expect(second.status).toBe("succeeded");
    for (const s of scripts) s.assertConsumed();

    const reviews2 = h.github.submittedReviews(PR, { all: true });
    expect(reviews2).toHaveLength(2);
    expect(reviews2[1]!.commitId).toBe(head2);
    expect(reviews2[1]!.comments).toHaveLength(0);
    // The verdict moves: the finding the first review raised is the one the
    // push fixed, and nothing holds the approval back (no ledger, no human
    // CHANGES_REQUESTED).
    expect(reviews2.map((x) => x.event)).toEqual(["REQUEST_CHANGES", "APPROVE"]);
    expect(reviews2[1]!.body).toContain("divide() now rejects a zero divisor");

    const history = await h.recordHistory();
    const [review, rereview] = history.runs.filter((x) => x.workflow === "pr-review");
    // First review: no prior review, so no triage; the evidence pipeline is
    // off by default, so the review phase is the only agent session.
    expect(review!.executions.map((e) => e.skill)).toEqual(["pr-review:review"]);
    expect(review!.skipped).toContain("pr-review:triage");
    // Re-review: triage runs, sizes the delta light, and the review follows.
    expect(rereview!.executions.map((e) => e.skill)).toEqual(["pr-review:triage", "pr-review:review"]);
    expect(rereview!.phases.map((p) => p.phase)).toEqual(["triage", "review", "post-review"]);
  });
});

describe("e2e: pr-review twins", () => {
  it("records the same history on both engines", () => expectTwinHistories("pr-review"));
});

/**
 * The `last-light/review` check (`review.postsCheck: true`), on both engines:
 * created at dispatch and bound to the run's row (a durable run binds it in
 * `afterCreate`, while the row is still queued), then concluded from the
 * row's terminal transition with the verdict actually posted.
 */
for (const twin of twins("pr-review-check", definition)) describe(`e2e: pr-review posts and concludes its check (${twin.engine})`, () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      ...twin.options,
      files: FILES,
      github: {
        pulls: [
          { number: PR, title: TITLE, body: "Adds `divide(a, b)`.", base_ref: "main", head_ref: HEAD, base_commit: "0000000", head_commit: "0000000", user: "contributor" },
        ],
      },
      config: { ...twin.options.config, review: { trigger: "eager", postsCheck: true } },
    });
    scripts.push(
      registerScript(
        "review",
        [
          {
            toolCalls: [
              {
                name: "write",
                args: {
                  path: ".lastlight/pr-review/findings.json",
                  content: JSON.stringify({
                    skip: false,
                    summary: "Adds divide(); it returns Infinity for a zero divisor.",
                    event: "REQUEST_CHANGES",
                    findings: [
                      {
                        path: "src/math.js",
                        existingCode: "  return a / b;",
                        line: 6,
                        severity: "Important",
                        title: "divide(x, 0) returns Infinity",
                        body: "A zero divisor silently yields Infinity.",
                      },
                    ],
                  }),
                },
              },
            ],
            usage: usage(4000, 200),
          },
          { text: "Wrote findings.json.", usage: usage(4100, 10) },
        ],
        { match: "Use the **pr-review** skill" },
      ),
    );
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("opens the check for the head, binds it to the run, and fails it with the REQUEST_CHANGES review", async () => {
    const r = { owner: h.owner, repo: h.repo };
    const base = h.mainSha();
    const head = h.pushCommit(HEAD, { "src/math.js": DIVIDE_BUGGY }, "feat: divide");
    h.setPullRef(PR, head);
    h.github.setHead(PR, head);
    h.github.setPullFiles(PR, h.diffFiles(base, head));
    const opened = await h.deliverWebhook(
      "pull_request",
      pullRequest(r, "opened", { number: PR, title: TITLE, body: "Adds `divide(a, b)`.", headRef: HEAD, headSha: head, baseSha: base }),
    );
    expect(opened.status).toBe(202);
    const run = await h.waitForRun(
      (runs) => runs.find((x) => x.workflowName === "pr-review" && ["failed", "succeeded"].includes(x.status)),
      { label: "pr-review", timeoutMs: 180_000 },
    );
    expect(run.status).toBe("succeeded");
    expect(run.engine ?? "yaml").toBe(twin.engine);
    for (const s of scripts) s.assertConsumed();
    // The terminal observer concludes the check off the row, asynchronously.
    const check = await until(() => h.github.checkRuns().find((c) => c.status === "completed"), "the review check to conclude");
    expect(h.github.checkRuns()).toHaveLength(1);
    expect(check).toMatchObject({ name: "last-light/review", head_sha: head, conclusion: "failure" });
    await h.recordHistory();
  });
});

describe("e2e: pr-review-check twins", () => {
  it("records the same history on both engines", () => expectTwinHistories("pr-review-check"));
});
