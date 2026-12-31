/**
 * `build` on the durable engine (#435 Phase 2): Architect → Executor →
 * Reviewer.
 *
 * - `guardrails` (`prompts/guardrails.md`): install, typecheck, lint, and the
 *   repo's full test command written to `.git/lastlight-gate.sh`. A `BLOCKED`
 *   in its output ends the run (the step `blocked`, its execution row marked
 *   failed with the rule's message, every later step skipped), unless the
 *   issue is a bootstrap task (label `lastlight:bootstrap`, or a title
 *   starting `guardrails:` / `[guardrails]`): then the bypass message is posted
 *   beside the checklist and the run continues.
 * - `guardrails_gate`: the script file `build/guardrails-gate.sh` ({@link gateScript}: `ISSUE_DIR`,
 *   `GATE_TIMEOUT_SECONDS`), run once under `gate.timeoutSeconds`; the same
 *   BLOCKED rule over its stdout (READY continues).
 * - `architect` (`prompts/architect.md`), then the `post_architect` approval
 *   gate when it is on for this run.
 * - `executor` (`prompts/executor.md`, skill `building`).
 * - `reviewer`: `reviewLoop` (`prompts/reviewer.md`, re-review
 *   `prompts/re-reviewer.md`, fix `prompts/fix.md`, up to 2 fix cycles, the
 *   `post_reviewer` gate before each fix when on). Its result is the prompt
 *   var `{{review.approved}}` / `{{review.cycles}}`.
 * - `pr` (`prompts/pr.md`): opens the PR, nothing more; `set_phase: complete`
 *   is the outcome's `terminalPhase`, and a `#N` in its output the run's PR
 *   (the checklist's PR link). Then the app effect `auto-merge`
 *   (`BUILD_AUTO_MERGE_EFFECT`) arms GitHub auto-merge when `autonomyMerge.auto`
 *   and the review approved, else says on the PR why not (#659).
 *
 * The approval gates and the autonomy facts are FROZEN OPTIONS (decision 20),
 * resolved at dispatch: `approvalGates` is the run's effective approval map
 * (operator ⊕ repo `approval:`, then — autonomous runs only — the stage's
 * `_autonomyGates` and the repo's `autonomy.gates`, each leaf true or false;
 * `composeRunApproval`), `autonomyMerge` is
 * `resolveAutonomyMerge` over the dispatch (`none` for a human's build). A
 * config change after the run parked does not move them.
 *
 * Ledger parity: each step but the review loop's records its phase-history
 * entry itself (`deferPhaseRecord`, then a `ledger: "phase"` note), as the
 * YAML engine's `persistPhase` does: once the step passed its BLOCKED rule
 * and its gate, never for a failed or BLOCKED one.
 *
 * Models follow `resolveModelVariant`: `{{models.<phase>}}`, else
 * `models.<phase>`, else the default (the fix: `models.fix`, else
 * `models.reviewer_fix`, else the default, else `models.reviewer`); the same
 * for variants.
 */

import { z } from "zod";
import { defineWorkflow, reviewLoop } from "lastlight-workflow-engine/durable";
import type { Json, ScriptRef, WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  lookupVar,
  modelFor,
  phase,
  phaseNote,
  postPrLink,
  turnFailed,
  variantFor,
  varText,
  type DurableConfigView,
  type PhaseMessages,
  type PhaseTurn,
  autonomyStage,
  oneBuildPerIssue,
  oneBuildPerTicket,
  slackBuildTarget,
  BUILD_AUTO_MERGE_EFFECT,
  buildAutoMergeArgs,
  type BuildAutoMergeResult,
} from "lastlight-core/workflows";

const MERGE = z.enum(["none", "auto", "auto-low-impact"]);

export const options = z.object({
  guardrailsModel: z.string().default(""),
  guardrailsVariant: z.string().default(""),
  architectModel: z.string().default(""),
  architectVariant: z.string().default(""),
  executorModel: z.string().default(""),
  executorVariant: z.string().default(""),
  /** The review AND the re-review. */
  reviewerModel: z.string().default(""),
  reviewerVariant: z.string().default(""),
  fixModel: z.string().default(""),
  fixVariant: z.string().default(""),
  prModel: z.string().default(""),
  prVariant: z.string().default(""),
  /** `gate.phaseTimeoutSeconds`: bounds guardrails, the gate command, the executor and every review/fix turn. 0 = none. */
  phaseTimeoutSeconds: z.number().int().nonnegative().default(0),
  /** The YAML `loop.max_cycles`. */
  maxCycles: z.number().int().positive().default(2),
  /** Which approval gates pause THIS run (frozen at dispatch). */
  approvalGates: z
    .object({ post_architect: z.boolean().default(false), post_reviewer: z.boolean().default(false) })
    .default({ post_architect: false, post_reviewer: false }),
  /** The dispatch crossed the build gate as an autonomous stage dispatch. */
  autonomous: z.boolean().default(false),
  /** The stage's merge policy (`resolveAutonomyMerge`; `none` for a human's build): `auto` lets the harness arm auto-merge on an approved review. */
  autonomyMerge: z
    .object({ configured: MERGE.default("none"), effective: MERGE.default("none"), auto: z.boolean().default(false) })
    .default({ configured: "none", effective: "none", auto: false }),
});

export type BuildOptions = z.output<typeof options>;

export function configLayer(cfg: DurableConfigView): Partial<BuildOptions> {
  // Each call names the step's model key and step name: the fallback chain
  // in `modelFor` / `variantFor` (config-view.ts).
  return {
    guardrailsModel: modelFor(cfg, "guardrails", "guardrails"),
    guardrailsVariant: variantFor(cfg, "guardrails", "guardrails"),
    architectModel: modelFor(cfg, "architect", "architect"),
    architectVariant: variantFor(cfg, "architect", "architect"),
    executorModel: modelFor(cfg, "executor", "executor"),
    executorVariant: variantFor(cfg, "executor", "executor"),
    reviewerModel: modelFor(cfg, "reviewer", "reviewer"),
    reviewerVariant: variantFor(cfg, "reviewer", "reviewer"),
    fixModel: modelFor(cfg, "fix", "reviewer_fix", "reviewer"),
    fixVariant: variantFor(cfg, "fix", "reviewer_fix", "reviewer"),
    prModel: modelFor(cfg, "pr", "pr"),
    prVariant: variantFor(cfg, "pr", "pr"),
    ...(cfg.gate ? { phaseTimeoutSeconds: cfg.gate.phaseTimeoutSeconds } : {}),
    approvalGates: {
      post_architect: cfg.approval?.post_architect === true,
      post_reviewer: cfg.approval?.post_reviewer === true,
    },
    autonomous: cfg.autonomous === true,
    ...(cfg.autonomyMerge ? { autonomyMerge: { ...cfg.autonomyMerge } } : {}),
  };
}

/** The YAML `on_output.contains_BLOCKED` bypass: `unless_label`. */
export const BOOTSTRAP_LABEL = "lastlight:bootstrap";
/** The YAML `on_output.contains_BLOCKED` bypass: `unless_title_matches` (case-insensitive). */
export const BOOTSTRAP_TITLE = "^(guardrails:|\\[guardrails\\])";

/** A `contains_BLOCKED` rule: the fail message (also the checklist detail and the failed row's reason) and the bypass note. */
export interface BlockedRule {
  message: string;
  bypassMessage: string;
}

export const GUARDRAILS_MESSAGES: PhaseMessages & { onBlocked: string } = {
  onSuccess: "Setup verified (install, typecheck, lint) — running the full test suite next",
  onBlocked:
    "**Guardrails check: BLOCKED** — missing foundational tooling.\n\n" +
    "See the guardrails report on branch `{{branch}}` at `{{issueDir}}/guardrails-report.md`.\n" +
    "Once you've added the missing tooling, ask me to build this issue again — the check will re-run against the current repo state.\n",
};
export const GUARDRAILS_BLOCKED: BlockedRule = {
  message: "Guardrails check: BLOCKED",
  bypassMessage:
    "**Guardrails check: BLOCKED** — but this is a bootstrap task\n" +
    "(label `lastlight:bootstrap` or \"guardrails:\" title prefix detected).\n" +
    "Proceeding with the build cycle so the architect can plan, and the\n" +
    "executor can install, the missing tooling. The guardrails report at\n" +
    "`{{issueDir}}/guardrails-report.md` lists what's missing.\n",
};

export const GATE_MESSAGES: PhaseMessages & { onBlocked: string } = {
  onStart: "running the full test suite (limit {{gate.timeoutSeconds}}s)…",
  onSkippedDone: "already verified",
  onSuccess: "READY — full test suite passed — [guardrails-report.md]({{artifactUrl guardrails-report.md}})",
  onBlocked:
    "**Guardrails check: BLOCKED** — the full test suite did not pass.\n\n" +
    "See `{{issueDir}}/guardrails-report.md` for the command, exit code and output tail.\n" +
    "Fix the suite (or raise `gate.timeoutSeconds` if it timed out), then ask me to build this issue again.\n",
};
export const GATE_BLOCKED: BlockedRule = {
  message: "Guardrails check: BLOCKED — full test suite gate",
  bypassMessage:
    "**Guardrails check: BLOCKED** (full test suite) — but this is a bootstrap task\n" +
    "(label `lastlight:bootstrap` or \"guardrails:\" title prefix detected).\n" +
    "Proceeding with the build cycle. The gate result is in\n" +
    "`{{issueDir}}/guardrails-report.md`.\n",
};

export const ARCHITECT_MESSAGES: PhaseMessages = {
  onSuccess: "Plan ready — [architect-plan.md]({{artifactUrl architect-plan.md}})",
};
/**
 * How to answer an approval gate: the dashboard link when the server has a
 * `publicUrl` to build it from (the `{{approvalUrl}}` helper renders empty
 * without one; the gate's id is always there), and the comment commands
 * either way.
 */
const APPROVAL_HOW =
  "{{#if publicUrl}}**Review & decide:** {{approvalUrl}}\n" +
  "**Or comment:** `{{botMention}} approve` / `{{botMention}} reject [reason]`\n{{/if}}" +
  "{{#if !publicUrl}}**To decide, comment:** `{{botMention}} approve` / `{{botMention}} reject [reason]`\n{{/if}}";

/** The YAML `approval_gate_message` (rendered with `{{approvalUrl}}` once the gate row exists). */
export const ARCHITECT_GATE_MESSAGE =
  "**Architect analysis complete** — approval required before implementation.\n\n" +
  "- Branch: `{{branch}}`\n" +
  "- Plan: {{#if externalizeArtifacts}}[architect-plan.md]({{artifactUrl architect-plan.md}}){{/if}}{{#if !externalizeArtifacts}}`{{issueDir}}/architect-plan.md`{{/if}}\n\n" +
  APPROVAL_HOW;

export const EXECUTOR_MESSAGES: PhaseMessages = {
  onStart: "implementing the architect's plan…",
  onSkippedDone: "already completed",
  onSuccess: "Implemented — [executor-summary.md]({{artifactUrl executor-summary.md}})",
};

/** The reviewer's YAML `loop.messages`. */
export const REVIEW_MESSAGES = {
  cycleStart: "independent verification (cycle {{cycle}})…",
  approved: "Approved — [reviewer-verdict.md]({{artifactUrl reviewer-verdict.md}})",
  requestChanges:
    "**Review: REQUEST_CHANGES** — [reviewer-verdict.md]({{artifactUrl reviewer-verdict.md}}) — fixing issues (cycle {{cycle}}/{{maxCycles}})...",
  fixStart: "**Starting fix loop** (cycle {{cycle}}/{{maxCycles}}) — addressing reviewer feedback...",
  fixFailed: "Fix cycle {{cycle}} failed. Proceeding to PR with known issues.",
  reviewIncomplete: "**Reviewer couldn't finish** — the review didn't complete (it was retried once), so the change hasn't been reviewed. No PR was opened.",
  maxCycles:
    "**Review: REQUEST_CHANGES** after {{maxCycles}} fix cycles — see [reviewer-verdict.md]({{artifactUrl reviewer-verdict.md}}). Proceeding with remaining issues noted.",
  maxCyclesNote: true,
};
/** The reviewer loop's YAML `on_pause_for_approval` (the `post_reviewer` gate's message). */
export const REVIEW_GATE_MESSAGE =
  "**Review: REQUEST_CHANGES** — approval required before fix loop.\n\n" +
  "- Verdict: {{#if externalizeArtifacts}}[reviewer-verdict.md]({{artifactUrl reviewer-verdict.md}}){{/if}}{{#if !externalizeArtifacts}}`{{issueDir}}/reviewer-verdict.md`{{/if}}\n\n" +
  APPROVAL_HOW;

export const PR_MESSAGES: PhaseMessages = { onStart: "packaging changes for review…" };

/** Beside the checklist when the harness didn't arm auto-merge (#659): `{{reason}}` says why. */
export const AUTO_MERGE_NOTE = "**Auto-merge not enabled**: {{reason}}. The PR needs a human to land it.";

/** The YAML `guardrails_gate` command, as a script file (`workflows/scripts/build/guardrails-gate.sh`). */
export const GATE_SCRIPT = "build/guardrails-gate.sh";

/** The gate script's parameters: the YAML command's `{{issueDir}}` and `{{gate.timeoutSeconds}}`. */
export function gateScript(vars: Record<string, Json>): ScriptRef {
  return {
    script: GATE_SCRIPT,
    env: { ISSUE_DIR: varText(vars.issueDir) ?? "", GATE_TIMEOUT_SECONDS: varText(lookupVar(vars, "gate.timeoutSeconds")) ?? "" },
  };
}

/** Is this a bootstrap task (the BLOCKED rules' `unless_label` / `unless_title_matches`)? */
export function isBootstrapTask(vars: { issueLabels?: unknown; issueTitle?: unknown }): boolean {
  const labels = Array.isArray(vars.issueLabels) ? vars.issueLabels : [];
  if (labels.includes(BOOTSTRAP_LABEL)) return true;
  return new RegExp(BOOTSTRAP_TITLE, "i").test(typeof vars.issueTitle === "string" ? vars.issueTitle : "");
}

/** The YAML engine's `contains_BLOCKED` test: anywhere in the output, any case. */
const saysBlocked = (output: string) => output.toUpperCase().includes("BLOCKED");

/**
 * The steps whose job includes `github_publish`: a publish whose last call
 * errored fails the step rather than going on with work that never reached
 * the branch (#634). An auto-merge the PR step can't enable is NOT a failure
 * (its prompt says to leave the PR for a human).
 */
const PUBLISH = ["github_publish"] as const;
/** A PR number in the `pr` step's answer, as `postPrLink` reads it. */
const PR_NUMBER = /#\d+/;

type Later = "guardrails_gate" | "architect" | "executor" | "reviewer" | "pr";

/**
 * Every step after a failed or BLOCKED one is trigger-rule skipped, as the
 * YAML chain cascades (`all_success`): a bare `skipped` transition each, which
 * also writes the skipped ledger row.
 */
async function skipFrom(ctx: WorkflowContext<unknown>, from: Later): Promise<void> {
  if (from === "guardrails_gate") await phaseNote(ctx, "guardrails_gate", "skipped");
  if (from === "guardrails_gate" || from === "architect") await phaseNote(ctx, "architect", "skipped");
  if (from !== "reviewer" && from !== "pr") await phaseNote(ctx, "executor", "skipped");
  if (from !== "pr") await phaseNote(ctx, "reviewer", "skipped");
  await phaseNote(ctx, "pr", "skipped");
}

/**
 * A guardrails phase: {@link phase}'s notes with the `BLOCKED` rule between
 * the turn and the success note. A BLOCKED output stops the run (the step
 * `blocked` and its row failed with the rule's one-line message, then the
 * phase's `onBlocked` text as a note beside the checklist, which names the
 * guardrails report) unless this is a bootstrap task, which posts the bypass
 * note and goes on. (The YAML engine let the rule's message shadow
 * `on_blocked`, so that text was never shown.)
 * Returns the run's outcome when it stops here. Pass `key` as a literal.
 */
async function guardedPhase(
  ctx: WorkflowContext<unknown>,
  key: "guardrails" | "guardrails_gate",
  messages: PhaseMessages & { onBlocked: string },
  rule: BlockedRule,
  bootstrap: boolean,
  turn: () => Promise<PhaseTurn>,
): Promise<WorkflowOutcome | undefined> {
  await phaseNote(ctx, key, "start", messages);
  const result = await turn();
  if (!result.success) {
    await phaseNote(ctx, key, "failure", messages);
    return turnFailed(key, result);
  }
  if (saysBlocked(result.output)) {
    if (!bootstrap) {
      await ctx.notify(`${key}:blocked`, rule.message, undefined, { step: key, status: "blocked", ledger: "failed" });
      // The step row shows only the rule's one line; the note beside the
      // checklist says what blocked and where the guardrails report is.
      await ctx.notify(`${key}:blocked-note`, messages.onBlocked);
      return { success: false, summary: rule.message };
    }
    await ctx.notify(`${key}:bypass`, rule.bypassMessage);
  }
  await phaseNote(ctx, key, "success", messages, undefined, "phase");
  return undefined;
}

export async function run(ctx: WorkflowContext<BuildOptions>, opts: BuildOptions = ctx.options): Promise<WorkflowOutcome> {
  const timeoutSeconds = opts.phaseTimeoutSeconds || undefined;
  const bootstrap = isBootstrapTask(ctx.vars);

  // ── guardrails ─────────────────────────────────────────────────────────────
  const guardrails = await guardedPhase(ctx, "guardrails", GUARDRAILS_MESSAGES, GUARDRAILS_BLOCKED, bootstrap, () =>
    ctx.agent("guardrails", {
      prompt: "prompts/guardrails.md",
      model: opts.guardrailsModel || undefined,
      variant: opts.guardrailsVariant || undefined,
      timeoutSeconds,
      access: "repo-write",
      mustSucceed: PUBLISH,
      deferPhaseRecord: true,
    }),
  );
  if (guardrails) {
    await skipFrom(ctx, "guardrails_gate");
    return guardrails;
  }

  // ── guardrails_gate: the harness runs the suite once, no model ────────────
  const gate = await guardedPhase(ctx, "guardrails_gate", GATE_MESSAGES, GATE_BLOCKED, bootstrap, () =>
    ctx.bash("guardrails_gate", gateScript(ctx.vars), { timeoutSeconds, access: "repo-write", deferPhaseRecord: true }),
  );
  if (gate) {
    await skipFrom(ctx, "architect");
    return gate;
  }

  // ── architect, then the post_architect gate ───────────────────────────────
  await phaseNote(ctx, "architect", "start", ARCHITECT_MESSAGES);
  const architect = await ctx.agent("architect", {
    prompt: "prompts/architect.md",
    model: opts.architectModel || undefined,
    variant: opts.architectVariant || undefined,
    access: "repo-write",
    mustSucceed: PUBLISH,
    deferPhaseRecord: true,
  });
  if (!architect.success) {
    await phaseNote(ctx, "architect", "failure", ARCHITECT_MESSAGES);
    await skipFrom(ctx, "executor");
    return turnFailed("architect", architect);
  }
  if (opts.approvalGates.post_architect) {
    const decision = await ctx.approval("post_architect", {
      summary: "architect complete — awaiting post_architect approval.",
      artifact: "architect-plan.md",
      message: ARCHITECT_GATE_MESSAGE,
      vars: { gateKey: "post_architect" },
      step: "architect",
    });
    // A rejection fails the run where it stands.
    if (!decision.approved) return { success: false, summary: `Rejected: ${decision.reason || "no reason given"}` };
    // Resumed past the gate, the step is marked done with no message, never
    // `on_success`'s.
    await phaseNote(ctx, "architect", "success", {}, undefined, "phase");
  } else {
    await phaseNote(ctx, "architect", "success", ARCHITECT_MESSAGES, undefined, "phase");
  }

  // ── executor ──────────────────────────────────────────────────────────────
  const executor = await phase(
    ctx,
    "executor",
    EXECUTOR_MESSAGES,
    () =>
      ctx.agent("executor", {
        prompt: "prompts/executor.md",
        skills: ["building"],
        model: opts.executorModel || undefined,
        variant: opts.executorVariant || undefined,
        timeoutSeconds,
        access: "repo-write",
        mustSucceed: PUBLISH,
        deferPhaseRecord: true,
      }),
    { ledger: "phase" },
  );
  if (!executor.success) {
    await skipFrom(ctx, "reviewer");
    return turnFailed("executor", executor);
  }

  // ── reviewer ⇄ fix ────────────────────────────────────────────────────────
  const turn = { skills: ["code-review", "building"], timeoutSeconds, access: "repo-write" as const };
  const loop = await reviewLoop(ctx, {
    name: "reviewer",
    step: "reviewer",
    stepLabel: "Reviewer",
    review: { ...turn, prompt: "prompts/reviewer.md", model: opts.reviewerModel || undefined, variant: opts.reviewerVariant || undefined },
    reReview: { ...turn, prompt: "prompts/re-reviewer.md", model: opts.reviewerModel || undefined, variant: opts.reviewerVariant || undefined },
    // Only the fix: `reviewLoop` reads a verdict from a review turn whatever
    // its outcome, so a review's `mustSucceed` would change nothing.
    fix: { ...turn, prompt: "prompts/fix.md", model: opts.fixModel || undefined, variant: opts.fixVariant || undefined, mustSucceed: PUBLISH },
    maxCycles: opts.maxCycles,
    approvalGate: opts.approvalGates.post_reviewer
      ? { gate: "post_reviewer", artifact: "reviewer-verdict.md", message: REVIEW_GATE_MESSAGE }
      : undefined,
    messages: REVIEW_MESSAGES,
  });
  if (loop.rejected) return { success: false, summary: `Rejected: ${loop.verdict}` };
  // A review that didn't complete, even retried, reviewed nothing (#655): no
  // PR, which in an `on_merge: auto` stage would also ask for auto-merge on
  // unreviewed code.
  if (loop.reviewIncomplete) {
    await phaseNote(ctx, "pr", "skipped");
    return { success: false, summary: `review didn't complete: ${turnFailed("reviewer", loop.last).summary}` };
  }
  // `output_var: review`: what the PR prompt renders as `{{review.*}}`.
  const review = { approved: loop.verdict === "APPROVED", cycles: loop.cycles };

  // ── pr ────────────────────────────────────────────────────────────────────
  const pr = await phase(
    ctx,
    "pr",
    PR_MESSAGES,
    () =>
      ctx.agent("pr", {
        prompt: "prompts/pr.md",
        model: opts.prModel || undefined,
        variant: opts.prVariant || undefined,
        access: "repo-write",
        deferPhaseRecord: true,
        vars: { review },
      }),
    // No PR number in its answer: no PR was opened, whatever the turn said
    // (#634). Not `mustSucceed` on the create call: a PR that already exists
    // fails it, and the agent then rightly names that one.
    { ledger: "phase", ok: (r) => PR_NUMBER.test(r.output) },
  );
  if (!pr.success) return turnFailed("pr", pr);
  if (!PR_NUMBER.test(pr.output)) return { success: false, summary: "pr: no pull request was opened" };
  // A failed fix still reaches the PR ("Proceeding to PR with known issues"),
  // but, as in the YAML run, the failed turn fails the run: no terminal marker.
  if (loop.fixFailed) return { success: false, summary: `reviewer fix cycle ${loop.cycles} failed` };
  const prNumber = await postPrLink(ctx, "pr", pr.output);
  // Auto-merge is the harness's decision, from the review's outcome (#659):
  // armed only in an `on_merge: auto` stage on an approved review.
  if (prNumber) {
    const merge = (await ctx.effect(
      "auto-merge",
      BUILD_AUTO_MERGE_EFFECT,
      buildAutoMergeArgs({ prNumber, auto: opts.autonomyMerge.auto, approved: review.approved, cycles: review.cycles }),
    )) as unknown as BuildAutoMergeResult;
    if (merge.ok && (merge.merge === "withheld" || merge.merge === "refused")) {
      await ctx.notify("pr:auto-merge", AUTO_MERGE_NOTE, { reason: merge.reason });
    } else if (!merge.ok && opts.autonomyMerge.auto) {
      // It couldn't even be tried (GitHub unreachable, say): said beside the
      // checklist, which goes through the run's own posting, not the PR. The
      // PR itself is fine, so the build still succeeds.
      const error = merge.error.length > 300 ? `${merge.error.slice(0, 300)}…` : merge.error;
      await ctx.notify("pr:auto-merge", AUTO_MERGE_NOTE, { reason: `GitHub couldn't be reached to set it up (${error})` });
    }
  }
  return { success: true, summary: "PR opened", terminalPhase: "complete", ...(prNumber ? { prNumber } : {}) };
}

export const definition = defineWorkflow({
  name: "build",
  version: "1",
  description: "Architect -> Executor -> Reviewer build cycle",
  options,
  policy: {
    gitAccess: "repo-write",
    workspace: "per-target-recreate",
    prepopulateSynthBranch: true,
    enrichIssueThread: true,
  },
  // The retired YAML's phase labels, its context phase dropped.
  checklist: {
    steps: [
      { key: "guardrails", label: "Guardrails · setup" },
      { key: "guardrails_gate", label: "Guardrails · full test suite" },
      { key: "architect", label: "Architect" },
      { key: "executor", label: "Executor" },
      { key: "reviewer", label: "Reviewer" },
      { key: "pr", label: "PR" },
    ],
  },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "build",
    description:
      "BUILD — The user is ASKING YOU (the bot) to make code changes NOW in a GitHub repo: implement a feature, fix a bug, create/send a PR, resolve an issue with code. BUILD requires a GitHub target — either an explicit repo reference (owner/name or github.com URL) in the message, OR an ISSUE TITLE context line indicating the comment is a reply on an existing issue/PR. If neither is present, classify as CHAT — local filesystem operations (\"delete files in ~/foo\", \"clean up my downloads\"), shell-style commands, or vague \"build something\" with no target are NOT BUILD.\n  BUILD is a REQUEST for NEW work directed at you. A comment that merely REPORTS work the human has ALREADY done is NOT BUILD — it is CHAT. Tells: past-tense (\"fixed\", \"done\", \"implemented\", \"added a test\", \"pushed a fix\", \"handled it\"), a reference to a commit the human made (\"addressed in <sha>\", \"see commit abc123\"), thanking you, or explaining/justifying a change they made in response to your review. These are status reports, not requests — classify them CHAT even when the comment is on a PR and even when it @-mentions you. Only classify BUILD when the human asks you to do NEW work (imperative request: \"fix X\", \"now also handle Y\", \"can you update Z\").\n",
    examples: [
      "\"build cliftonc/drizzle-cube#42\" → INTENT: BUILD, REPO: cliftonc/drizzle-cube, ISSUE: 42, REASON: NONE",
      "\"lets build this!\" with ISSUE TITLE \"Security Review\" → INTENT: BUILD, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"go ahead\" with ISSUE TITLE \"Add CSV export\" → INTENT: BUILD, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"now also handle the GET /sql case please\" with ISSUE TITLE \"Port adapters\" → INTENT: BUILD, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"Thanks @last-light — addressed in 49ccadf. Fixed the nested body in the core and added a regression test; point 3 is intentional, confirmed with the maintainer.\" with ISSUE TITLE \"Port fastify/hono/nextjs adapters\" → INTENT: CHAT, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"done, pushed a fix for the type error in 1a2b3c4\" with ISSUE TITLE \"Fix build\" → INTENT: CHAT, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"delete any files in ~/work/lastlight/docs\" → INTENT: CHAT, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"can you remove the old docs folder for me\" (no ISSUE TITLE, no repo) → INTENT: CHAT, REPO: NONE, ISSUE: NONE, REASON: NONE",
      "\"build something cool\" (no repo, no ISSUE TITLE) → INTENT: CHAT, REPO: NONE, ISSUE: NONE, REASON: NONE",
    ],
  },
  chat: {
    trigger: "build owner/repo#N",
    summary: "Implement or fix a specific issue",
    deflect: ["build this","implement this","fix this bug"],
    reply: "reply: \"tell me `build owner/repo#N` (open the GitHub issue first if needed)\"",
  },
  on: [
    // The autonomy pipeline: a stage's `enter` label, when this is the stage's workflow.
    { event: "issue.labeled", guard: autonomyStage },
    // One build per issue at a time (#633): a second would delete the first's checkout.
    { intent: "build", in: ["issue"], guard: oneBuildPerIssue },
    // No repo named: the classifier over-fired on an imperative verb; chat
    // answers. A named issue gets one build at a time, as above.
    { intent: "build", in: ["slack"], guard: slackBuildTarget },
    // From a Jira mention (#501, phase 3): one build per ticket at a time. The
    // ticket follows it (`engine/jira/sync.ts`).
    { intent: "build", in: ["jira"], guard: oneBuildPerTicket },
  ],
  assets: {
    prompts: [
      "prompts/architect.md",
      "prompts/executor.md",
      "prompts/fix.md",
      "prompts/guardrails.md",
      "prompts/pr.md",
      "prompts/re-reviewer.md",
      "prompts/reviewer.md",
    ],
    skills: ["building", "code-review"],
  },
  run: (ctx) => run(ctx),
});
