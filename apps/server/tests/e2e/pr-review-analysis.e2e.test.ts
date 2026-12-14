/**
 * Scenario d — pr-review with the review evidence pipeline ON
 * (`review.analysis.enabled`), as production runs it: a first review, a
 * maintainer resolving the bot's thread, then a re-review whose ledger records
 * the resolution.
 *
 *   opened → facts → seed → units → survey-units (one in-process model call
 *   per unit) → units-ingest → site-plan → site-review (a fan-out of agent
 *   sessions, one per site, each gated by `sites --check`) → merge → select
 *   (gated by `sites --check-select`) → site-finalize → reconcile →
 *   post-review: ONE inline comment, and the review ledger opens with the
 *   finding `open`.
 *
 *   A maintainer resolves that thread (GraphQL `resolveReviewThread`), and the
 *   contributor pushes an unrelated change (a README) → synchronize → the
 *   pipeline runs again, scoped against the prior review's units: only the
 *   README unit is surveyed, it yields nothing, no site is planned, `select`
 *   skips and no agent runs → post-review folds the ledger: it reads the
 *   threads (there is an open finding to settle), records the finding
 *   `resolved`, and — with no open bot thread left — approves.
 *
 * The models: the survey is a plain completion, so it goes to the harness's
 * loopback OpenAI-compatible provider (`e2ehelper/survey`, the deployment
 * gateway seam); the investigators and `select` are scripted agentic-pi
 * sessions. The `review` phase does not run: with the pipeline on,
 * `site-finalize` writes findings.json and `skipReview` skips it.
 *
 * On both engines (#435 slice 13b): the YAML run writes
 * `histories/pr-review-analysis.json`, the durable port
 * `pr-review-analysis-durable.json`, and the two must match.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { BOT_NAME, defaultHelperReply, startHarness, type Harness } from "./harness.js";
import { pullRequest } from "./payloads.js";
import { expectTwinHistories, twins } from "./twins.js";
import { definition } from "#src/workflows/durable/workflows/pr-review.js";

const PR = 4;
const HEAD = "feature/divide";
const TITLE = "Add a divide helper";
const BODY = "Adds `divide(a, b)`.";

const FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.0.0", type: "module" }, null, 2) + "\n",
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
};
// Line 6 is `  return a / b;`.
const DIVIDE = FILES["src/math.js"] + "\nexport function divide(a, b) {\n  return a / b;\n}\n";
const DEFECT_LINE = 6;
const TITLE_OF_FINDING = "divide(x, 0) returns Infinity";

const usage = (input: number, output: number) => ({ input, output });

/**
 * The survey's reply for one unit: one contract defect on the divide line for
 * the unit that shows it, nothing for any other (round 2's README). Shape: the
 * `responseSchema` code-facts writes into units.json.
 */
function surveyReply(user: string): string {
  const unitId = /u-[0-9a-f]{6,}/.exec(user)?.[0] ?? "unknown";
  if (!user.includes("return a / b")) return JSON.stringify({ unitId, answers: [], defects: [] });
  return JSON.stringify({
    unitId,
    answers: [],
    defects: [
      {
        family: "contract",
        claim: "divide(a, 0) returns Infinity instead of rejecting a zero divisor",
        file: "src/math.js",
        line: DEFECT_LINE,
        evidence: {
          subject: "divide(a, b) with b === 0",
          control_site: "none",
          control_text: "",
          authority: "unknown",
          order_ok: "unknown",
          cannot_distinguish: "a zero divisor from any other number",
          bypass: "none found",
          in_changed_hunk: true,
          consequence: "callers persist Infinity (or NaN for 0/0) as a number",
          trigger: "input",
          crosses_boundary: false,
          capability_gained: null,
        },
      },
    ],
  });
}

/**
 * An investigator for a site with nothing anchored — the survey's "no
 * <family> hypothesis" rows, which production investigates too. A `none` is
 * earned: one checked suspicion whose probe EXECUTES, with a transcript whose
 * first line echoes the command (`sites --check`).
 */
function noneInvestigator(siteId: string) {
  const dir = `.lastlight/pr-review/sites/${siteId}`;
  const command = "node src/math.js";
  return registerScript(
    "review-site",
    [
      {
        toolCalls: [{ name: "bash", args: { command: `mkdir -p ${dir} && { echo "$ ${command}"; ${command}; echo "exit=$?"; } > ${dir}/probe.txt 2>&1; cat ${dir}/probe.txt` } }],
        usage: usage(2500, 60),
      },
      {
        toolCalls: [
          {
            name: "write",
            args: {
              path: `${dir}.findings.jsonl`,
              content:
                JSON.stringify({
                  site: siteId,
                  none: true,
                  reason: "The module loads and holds no state; nothing at this site misbehaves.",
                  checked: [{ suspicion: "loading the module has side effects", command, transcript: `${dir}/probe.txt`, outcome: "exit=0, no output" }],
                }) + "\n",
            },
          },
        ],
        usage: usage(2700, 120),
        expect: (ctx) => {
          if (!JSON.stringify(ctx.toolResults).includes("exit=0")) throw new Error(`${siteId}: the probe did not run`);
        },
      },
      { text: `No finding at ${siteId}.`, usage: usage(2800, 10) },
    ],
    { match: siteId },
  );
}

/** The investigator for the site the survey anchored: one finding, from reading the code. */
function defectInvestigator() {
  return registerScript(
    "review-site",
    [
      {
        toolCalls: [
          {
            name: "write",
            args: {
              path: ".lastlight/pr-review/sites/site-001.findings.jsonl",
              content:
                JSON.stringify({
                  site: "site-001",
                  path: "src/math.js",
                  line: DEFECT_LINE,
                  title: TITLE_OF_FINDING,
                  mechanism: "`a / b` with `b === 0` evaluates to Infinity (NaN for 0/0); nothing checks the divisor.",
                  consequence: "Callers persist Infinity as an ordinary number.",
                  importance: "must-fix",
                  strength: "read",
                }) + "\n",
            },
          },
        ],
        usage: usage(3000, 200),
      },
      { text: "Wrote one finding for site-001.", usage: usage(3200, 20) },
    ],
    { match: "site-001" },
  );
}

/** `select` over the merged findings: the one defect, posted as must-fix. */
function select() {
  return registerScript("review-select", [
    {
      toolCalls: [
        {
          name: "write",
          args: {
            path: ".lastlight/pr-review/sites/selected.json",
            content: JSON.stringify({
              summary: "Adds divide(); a zero divisor slips through.",
              items: [{ findings: ["F1"], title: TITLE_OF_FINDING, importance: "must-fix", fix: "Throw a RangeError when b === 0." }],
            }),
          },
        },
      ],
      usage: usage(4000, 150),
      expect: (ctx) => {
        if (!ctx.prompt.includes("F1")) throw new Error("the merged findings did not reach select");
      },
    },
    { text: "Selected one item.", usage: usage(4100, 10) },
  ]);
}

for (const twin of twins("pr-review-analysis", definition)) describe(`e2e: pr-review with review.analysis on (sites pipeline, thread resolution, ledger) (${twin.engine})`, () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      ...twin.options,
      files: FILES,
      github: {
        pulls: [
          { number: PR, title: TITLE, body: BODY, base_ref: "main", head_ref: HEAD, base_commit: "0000000", head_commit: "0000000", user: "contributor" },
        ],
      },
      models: { "review-site": "review-site", "review-select": "review-select" },
      config: {
        ...twin.options.config,
        review: { trigger: "eager", analysis: { enabled: true } },
        models: { "review-survey": "e2ehelper/survey" },
      },
      helperLlm: (req) => (req.model === "survey" ? surveyReply(req.user) : defaultHelperReply(req)),
    });

    // Round 1 plans four sites: the anchored defect, and one per family the
    // survey answered with nothing (unanchored, and investigated all the same).
    // Round 2 is scoped against the prior review: the divide unit is unchanged
    // and not re-surveyed, the README unit has nothing, so no site is planned,
    // `select` is skipped, and no agent runs at all.
    scripts.push(defectInvestigator(), noneInvestigator("site-002"), noneInvestigator("site-003"), noneInvestigator("site-004"), select());
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("posts the pipeline's finding, then records the maintainer's resolution in the ledger", async () => {
    const r = { owner: h.owner, repo: h.repo };
    const base = h.mainSha();
    const failures = () => scripts.flatMap((s) => s.failures.map((f) => f.message));

    // ── Round 1 ──────────────────────────────────────────────────────────
    const head1 = h.pushCommit(HEAD, { "src/math.js": DIVIDE }, "feat: divide");
    h.setPullRef(PR, head1);
    h.github.setHead(PR, head1);
    h.github.setPullFiles(PR, h.diffFiles(base, head1));
    const opened = await h.deliverWebhook(
      "pull_request",
      pullRequest(r, "opened", { number: PR, title: TITLE, body: BODY, headRef: HEAD, headSha: head1, baseSha: base }),
    );
    expect(opened.status).toBe(202);
    const first = await h.waitForRun(
      (runs) => runs.find((x) => x.workflowName === "pr-review" && ["failed", "succeeded"].includes(x.status)),
      { label: "first pr-review", timeoutMs: 240_000 },
    );
    expect(failures()).toEqual([]);
    expect(first.status).toBe("succeeded");
    expect(first.engine ?? "yaml").toBe(twin.engine);

    const surveyed = h.helperLlmCalls.filter((c) => c.model === "survey");
    expect(surveyed.length).toBeGreaterThan(0);

    const reviews1 = h.github.submittedReviews(PR, { all: true });
    expect(reviews1).toHaveLength(1);
    expect(reviews1[0]!.commitId).toBe(head1);
    expect(reviews1[0]!.comments.map((c) => [c.path, c.line])).toEqual([["src/math.js", DEFECT_LINE]]);
    expect(reviews1[0]!.comments[0]!.body).toContain(TITLE_OF_FINDING);

    const ledger1 = (await h.db.runs.getRun(first.id))?.scratch?.reviewLedger as
      | { findings: Array<{ fp: string; path: string; status: string; tier: string }> }
      | undefined;
    expect(ledger1?.findings.map((f) => [f.path, f.tier, f.status])).toEqual([["src/math.js", "inline", "open"]]);

    // ── A maintainer resolves the bot's thread ───────────────────────────
    const [thread] = h.github.threads(PR);
    expect(thread).toMatchObject({ path: "src/math.js", author: `${BOT_NAME}[bot]`, isResolved: false });
    const resolved = await fetch(`${h.github.url}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: "mutation($input: ResolveReviewThreadInput!) { resolveReviewThread(input: $input) { thread { isResolved } } }",
        variables: { input: { threadId: thread!.id } },
      }),
    });
    expect(((await resolved.json()) as { data: { resolveReviewThread: { thread: { isResolved: boolean } } } }).data.resolveReviewThread.thread.isResolved).toBe(true);

    // ── Round 2: an unrelated push ───────────────────────────────────────
    const head2 = h.pushCommit(HEAD, { "README.md": "# widgets\n\n`divide(a, b)` divides.\n" }, "docs: mention divide");
    h.setPullRef(PR, head2);
    h.github.setHead(PR, head2);
    h.github.setPullFiles(PR, h.diffFiles(base, head2));
    const sync = await h.deliverWebhook(
      "pull_request",
      pullRequest(r, "synchronize", { number: PR, title: TITLE, body: BODY, headRef: HEAD, headSha: head2, baseSha: base }, { before: head1, after: head2 }),
    );
    expect(sync.status).toBe(202);
    const second = await h.waitForRun(
      (runs) => runs.find((x) => x.workflowName === "pr-review" && x.id !== first.id && ["failed", "succeeded"].includes(x.status)),
      { label: "re-review", timeoutMs: 240_000 },
    );
    expect(failures()).toEqual([]);
    expect(second.status).toBe("succeeded");
    for (const s of scripts) s.assertConsumed();

    // The fold read the threads and closed the finding on the maintainer's word.
    // Asserted by fingerprint rather than as the whole list: round 2's
    // conservation floor also re-files the (cached) contract hypothesis on the
    // same line, which the fold currently adds as a separate `withheld` entry
    // beside the closed one — recorded in the history, not pinned here.
    const ledger2 = (await h.db.runs.getRun(second.id))?.scratch?.reviewLedger as
      | { rounds: number; findings: Array<{ fp: string; path: string; status: string }> }
      | undefined;
    expect(ledger2?.rounds).toBe(2);
    expect(ledger2?.findings.find((f) => f.fp === ledger1!.findings[0]!.fp)?.status).toBe("resolved");

    // Nothing new to raise, and no open bot thread left to hold the verdict back.
    const reviews2 = h.github.submittedReviews(PR, { all: true });
    expect(reviews2).toHaveLength(2);
    expect(reviews2[1]!.commitId).toBe(head2);
    expect(reviews2[1]!.comments).toHaveLength(0);
    expect(reviews2.map((x) => x.event)).toEqual(["COMMENT", "APPROVE"]);
    // Round 2 surveyed only the README unit; the divide unit was unchanged.
    expect(h.helperLlmCalls.filter((c) => c.model === "survey").length).toBe(surveyed.length + 1);

    const history = await h.recordHistory();
    const [review, rereview] = history.runs.filter((x) => x.workflow === "pr-review");
    // The fan-out's lanes start together: their rows are compared as a set.
    const lane = /^site-review_branch_site-\d+$/;
    const phases = (run: typeof review) => {
      const names = run!.executions.map((e) => e.skill.replace(/^pr-review:/, ""));
      const first = names.findIndex((n) => lane.test(n));
      if (first < 0) return names;
      let end = first;
      while (end < names.length && lane.test(names[end]!)) end++;
      return [...names.slice(0, first), ...names.slice(first, end).sort(), ...names.slice(end)];
    };
    // With the pipeline on, triage and `review` are skipped (site-finalize
    // writes findings.json); the probe phases stay detached.
    const detached = ["pr-review:falsify", "pr-review:prepare", "pr-review:probe-plan", "pr-review:review", "pr-review:triage"];
    expect(review!.skipped).toEqual(detached);
    expect(phases(review)).toEqual([
      "facts", "seed", "units", "survey-units", "units-ingest", "site-plan",
      "site-review_branch_site-001", "site-review_branch_site-002", "site-review_branch_site-003", "site-review_branch_site-004",
      "site-review_branch_site-001_check", "site-review_branch_site-002_check", "site-review_branch_site-003_check", "site-review_branch_site-004_check",
      "merge", "select_iter_1", "select_iter_1_check", "site-finalize", "reconcile",
    ]);
    // Round 2 plans no site, so the fan-out has no branch and `select` skips.
    expect(rereview!.skipped).toEqual([...detached, "pr-review:select"].sort());
    expect(phases(rereview)).toEqual(["facts", "seed", "units", "survey-units", "units-ingest", "site-plan", "merge", "site-finalize", "reconcile"]);
  });
});

describe("e2e: pr-review-analysis twins", () => {
  // A generic-loop round that meets its condition appends its label twice on
  // the YAML engine (`select_iter_1`), once on the durable one. The fan-out's
  // lanes start together on both engines, so their rows compare as a set.
  it("records the same history on both engines", () => expectTwinHistories("pr-review-analysis", [], { foldRepeatedPhases: true, concurrentRows: /^pr-review:site-review_branch_site-\d+$/ }));
});
