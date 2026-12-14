/**
 * `build` on the durable engine (#435 Phase 2): Architect → Executor →
 * Reviewer, from `workflows/build.yaml`.
 *
 * - `phase_0`, `type: context`: a dashboard marker, no step, no checklist row.
 * - `guardrails` (`prompts/guardrails.md`): install, typecheck, lint, and the
 *   repo's full test command written to `.git/lastlight-gate.sh`. A `BLOCKED`
 *   in its output ends the run (the step `blocked`, its execution row marked
 *   failed with the rule's message, every later step skipped), unless the
 *   issue is a bootstrap task (label `lastlight:bootstrap`, or a title
 *   starting `guardrails:` / `[guardrails]`): then the bypass message is posted
 *   beside the checklist and the run continues.
 * - `guardrails_gate`: the YAML's `type: bash` command, verbatim
 *   ({@link GATE_COMMAND}), run once under `gate.timeoutSeconds`; the same
 *   BLOCKED rule over its stdout (READY continues).
 * - `architect` (`prompts/architect.md`), then the `post_architect` approval
 *   gate when it is on for this run.
 * - `executor` (`prompts/executor.md`, skill `building`).
 * - `reviewer`: `reviewLoop` (`prompts/reviewer.md`, re-review
 *   `prompts/re-reviewer.md`, fix `prompts/fix.md`, up to 2 fix cycles, the
 *   `post_reviewer` gate before each fix when on). Its result is the prompt
 *   var `{{review.approved}}` / `{{review.cycles}}` (the YAML `output_var`).
 * - `pr` (`prompts/pr.md`): `{{autonomyMerge.auto}}` decides whether it asks
 *   for auto-merge; `set_phase: complete` is the outcome's `terminalPhase`,
 *   and a `#N` in its output the run's PR (the checklist's PR link).
 *
 * The approval gates and the autonomy facts are FROZEN OPTIONS (decision 20),
 * resolved at dispatch: `approvalGates` is the run's effective approval map
 * (the operator's or the repo layer's add-only map, unioned with the
 * autonomy stage's `_autonomyGates` from the build gate), `autonomyMerge` is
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
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "./config-view.js";
import { phaseNote, postPrLink, type PhaseMessages } from "../lib/phase-notes.js";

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
  /** `{{autonomyMerge.*}}` for `prompts/pr.md` (`resolveAutonomyMerge`; `none` for a human's build). */
  autonomyMerge: z
    .object({ configured: MERGE.default("none"), effective: MERGE.default("none"), auto: z.boolean().default(false) })
    .default({ configured: "none", effective: "none", auto: false }),
});

export type BuildOptions = z.output<typeof options>;

export function configLayer(cfg: DurableConfigView): Partial<BuildOptions> {
  // Each call names the YAML phase's template key and phase name: the YAML
  // engine's fallback chain (`modelFor` / `variantFor`, config-view.ts).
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
/** The YAML `approval_gate_message` (rendered with `{{approvalUrl}}` once the gate row exists). */
export const ARCHITECT_GATE_MESSAGE =
  "**Architect analysis complete** — approval required before implementation.\n\n" +
  "- Branch: `{{branch}}`\n" +
  "- Plan: `{{issueDir}}/architect-plan.md`\n\n" +
  "**Review & decide:** {{approvalUrl}}\n" +
  "**Or comment:** `{{botMention}} approve` / `{{botMention}} reject [reason]`\n";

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
  maxCycles:
    "**Review: REQUEST_CHANGES** after {{maxCycles}} fix cycles — see [reviewer-verdict.md]({{artifactUrl reviewer-verdict.md}}). Proceeding with remaining issues noted.",
  maxCyclesNote: true,
};
/** The reviewer loop's YAML `on_pause_for_approval` (the `post_reviewer` gate's message). */
export const REVIEW_GATE_MESSAGE =
  "**Review: REQUEST_CHANGES** — approval required before fix loop.\n\n" +
  "- Verdict: `{{issueDir}}/reviewer-verdict.md`\n\n" +
  "**Review & decide:** {{approvalUrl}}\n" +
  "**Or comment:** `{{botMention}} approve` / `{{botMention}} reject [reason]`\n";

export const PR_MESSAGES: PhaseMessages = { onStart: "packaging changes for review…" };

/** The YAML `guardrails_gate` command, verbatim (rendered with `{{issueDir}}` and `{{gate.timeoutSeconds}}`). */
export const GATE_COMMAND = [
  "dir='{{issueDir}}'",
  "limit='{{gate.timeoutSeconds}}'",
  "gate=.git/lastlight-gate.sh",
  "log=.git/lastlight-gate.log",
  "mkdir -p \"$dir\"",
  "set_status() {",
  "  { grep -v '^guardrails_status:' \"$dir/status.md\" 2>/dev/null; echo \"guardrails_status: $1\"; } > \"$dir/status.md.tmp\"",
  "  mv \"$dir/status.md.tmp\" \"$dir/status.md\"",
  "}",
  "report() {",
  "  {",
  "    echo ''",
  "    echo '## Full test suite gate (run by the harness)'",
  "    echo ''",
  "    echo \"- Verdict: $1 — $2\"",
  "    if [ -f \"$gate\" ]; then echo \"- Command (\\`$gate\\`):\"; echo '```sh'; cat \"$gate\"; echo '```'; fi",
  "    if [ -n \"${code:-}\" ]; then",
  "      echo \"- Exit code: $code · duration: ${dur}s · limit: gate.timeoutSeconds=${limit}s\"",
  "      echo ''; echo 'Last 60 lines of output:'; echo '```'; tail -n 60 \"$log\"; echo '```'",
  "    fi",
  "  } >> \"$dir/guardrails-report.md\"",
  "}",
  "block() { set_status BLOCKED; report BLOCKED \"$1\"; echo \"BLOCKED — $1\"; exit 0; }",
  "if grep -qs '^guardrails_status: READY' \"$dir/status.md\"; then",
  "  echo 'READY — guardrails already verified (the full test suite passed on an earlier run)'; exit 0",
  "fi",
  "# BOOTSTRAP is written by the agent, so it only waives a suite that does not",
  "# exist yet: a gate script present means there IS a suite, and it always runs.",
  "if [ ! -f \"$gate\" ] && grep -qs '^guardrails_status: BOOTSTRAP' \"$dir/status.md\"; then",
  "  echo 'READY — bootstrap build: no test suite to gate yet (the executor establishes it)'; exit 0",
  "fi",
  "case \"$limit\" in ''|*[!0-9]*) block \"gate.timeoutSeconds is not set in the run context (got '$limit')\";; esac",
  "[ -f \"$gate\" ] || block \"guardrails did not produce a gate command ($gate is missing)\"",
  "start=$(date +%s)",
  "if command -v timeout >/dev/null 2>&1; then",
  "  timeout -k 30 \"$limit\" bash \"$gate\" > \"$log\" 2>&1; code=$?",
  "else",
  "  echo '(no coreutils timeout on this host: bounded by the phase timeout only)' > \"$log\"",
  "  bash \"$gate\" >> \"$log\" 2>&1; code=$?",
  "fi",
  "dur=$(( $(date +%s) - start ))",
  "if [ \"$code\" -eq 0 ]; then",
  "  set_status READY",
  "  report READY \"full test suite passed (exit 0) in ${dur}s\"",
  "  echo \"READY — full test suite passed (exit 0) in ${dur}s\"",
  "  exit 0",
  "fi",
  "if [ \"$code\" -eq 124 ] || { [ \"$code\" -eq 137 ] && [ \"$dur\" -ge \"$limit\" ]; }; then",
  "  reason=\"full test suite did not finish within gate.timeoutSeconds (${limit}s) — raise gate.timeoutSeconds in the overlay or .lastlight/lastlight.yml\"",
  "else",
  "  reason=\"full test suite failed (exit $code)\"",
  "fi",
  "set_status BLOCKED",
  "report BLOCKED \"$reason\"",
  "echo \"BLOCKED — $reason\"",
  "echo ''",
  "echo 'Last 60 lines of output:'",
  "tail -n 60 \"$log\"",
  "exit 0",
].join("\n") + "\n";

/** Is this a bootstrap task (the BLOCKED rules' `unless_label` / `unless_title_matches`)? */
export function isBootstrapTask(vars: { issueLabels?: unknown; issueTitle?: unknown }): boolean {
  const labels = Array.isArray(vars.issueLabels) ? vars.issueLabels : [];
  if (labels.includes(BOOTSTRAP_LABEL)) return true;
  return new RegExp(BOOTSTRAP_TITLE, "i").test(typeof vars.issueTitle === "string" ? vars.issueTitle : "");
}

/** The YAML engine's `contains_BLOCKED` test: anywhere in the output, any case. */
const saysBlocked = (output: string) => output.toUpperCase().includes("BLOCKED");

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

const failed = (step: string, r: { error?: string; stopReason?: string }): WorkflowOutcome => ({
  success: false,
  summary: r.error || `${step} failed (${r.stopReason ?? "unknown"})`,
});

export async function run(ctx: WorkflowContext<BuildOptions>, opts: BuildOptions = ctx.options): Promise<WorkflowOutcome> {
  const timeoutSeconds = opts.phaseTimeoutSeconds || undefined;
  const bootstrap = isBootstrapTask(ctx.vars);

  // ── guardrails ─────────────────────────────────────────────────────────────
  await phaseNote(ctx, "guardrails", "start", GUARDRAILS_MESSAGES);
  const guardrails = await ctx.agent("guardrails", {
    prompt: "prompts/guardrails.md",
    model: opts.guardrailsModel || undefined,
    variant: opts.guardrailsVariant || undefined,
    timeoutSeconds,
    access: "repo-write",
    deferPhaseRecord: true,
  });
  if (!guardrails.success) {
    await phaseNote(ctx, "guardrails", "failure", GUARDRAILS_MESSAGES);
    await skipFrom(ctx, "guardrails_gate");
    return failed("guardrails", guardrails);
  }
  if (saysBlocked(guardrails.output)) {
    if (!bootstrap) {
      // The rule's `message` wins over `messages.on_blocked` in the YAML engine
      // (`rule.message || on_blocked`), so the step's detail and the failed
      // row's reason are both the rule message.
      await ctx.notify("guardrails:blocked", GUARDRAILS_BLOCKED.message, undefined, {
        step: "guardrails",
        status: "blocked",
        ledger: "failed",
      });
      await skipFrom(ctx, "guardrails_gate");
      return { success: false, summary: GUARDRAILS_BLOCKED.message };
    }
    await ctx.notify("guardrails:bypass", GUARDRAILS_BLOCKED.bypassMessage);
  }
  await phaseNote(ctx, "guardrails", "success", GUARDRAILS_MESSAGES, undefined, "phase");

  // ── guardrails_gate: the harness runs the suite once, no model ────────────
  await phaseNote(ctx, "guardrails_gate", "start", GATE_MESSAGES);
  const gate = await ctx.bash("guardrails_gate", GATE_COMMAND, { timeoutSeconds, access: "repo-write", deferPhaseRecord: true });
  if (!gate.success) {
    await phaseNote(ctx, "guardrails_gate", "failure", GATE_MESSAGES);
    await skipFrom(ctx, "architect");
    return failed("guardrails_gate", gate);
  }
  if (saysBlocked(gate.output)) {
    if (!bootstrap) {
      await ctx.notify("guardrails_gate:blocked", GATE_BLOCKED.message, undefined, {
        step: "guardrails_gate",
        status: "blocked",
        ledger: "failed",
      });
      await skipFrom(ctx, "architect");
      return { success: false, summary: GATE_BLOCKED.message };
    }
    await ctx.notify("guardrails_gate:bypass", GATE_BLOCKED.bypassMessage);
  }
  await phaseNote(ctx, "guardrails_gate", "success", GATE_MESSAGES, undefined, "phase");

  // ── architect, then the post_architect gate ───────────────────────────────
  await phaseNote(ctx, "architect", "start", ARCHITECT_MESSAGES);
  const architect = await ctx.agent("architect", {
    prompt: "prompts/architect.md",
    model: opts.architectModel || undefined,
    variant: opts.architectVariant || undefined,
    access: "repo-write",
    deferPhaseRecord: true,
  });
  if (!architect.success) {
    await phaseNote(ctx, "architect", "failure", ARCHITECT_MESSAGES);
    await skipFrom(ctx, "executor");
    return failed("architect", architect);
  }
  if (opts.approvalGates.post_architect) {
    const decision = await ctx.approval("post_architect", {
      summary: "architect complete — awaiting post_architect approval.",
      artifact: "architect-plan.md",
      message: ARCHITECT_GATE_MESSAGE,
      vars: { gateKey: "post_architect" },
      step: "architect",
    });
    // A rejection fails the run where it stands (the YAML `resolveGateAndFail`).
    if (!decision.approved) return { success: false, summary: `Rejected: ${decision.reason || "no reason given"}` };
    // Resumed past the gate, the YAML engine marks the step done with its
    // `on_skipped_done` (none), never `on_success`.
    await phaseNote(ctx, "architect", "success", {}, undefined, "phase");
  } else {
    await phaseNote(ctx, "architect", "success", ARCHITECT_MESSAGES, undefined, "phase");
  }

  // ── executor ──────────────────────────────────────────────────────────────
  await phaseNote(ctx, "executor", "start", EXECUTOR_MESSAGES);
  const executor = await ctx.agent("executor", {
    prompt: "prompts/executor.md",
    skills: ["building"],
    model: opts.executorModel || undefined,
    variant: opts.executorVariant || undefined,
    timeoutSeconds,
    access: "repo-write",
    deferPhaseRecord: true,
  });
  if (!executor.success) {
    await phaseNote(ctx, "executor", "failure", EXECUTOR_MESSAGES);
    await skipFrom(ctx, "reviewer");
    return failed("executor", executor);
  }
  await phaseNote(ctx, "executor", "success", EXECUTOR_MESSAGES, undefined, "phase");

  // ── reviewer ⇄ fix ────────────────────────────────────────────────────────
  const turn = { skills: ["code-review", "building"], timeoutSeconds, access: "repo-write" as const };
  const loop = await reviewLoop(ctx, {
    name: "reviewer",
    step: "reviewer",
    stepLabel: "Reviewer",
    review: { ...turn, prompt: "prompts/reviewer.md", model: opts.reviewerModel || undefined, variant: opts.reviewerVariant || undefined },
    reReview: { ...turn, prompt: "prompts/re-reviewer.md", model: opts.reviewerModel || undefined, variant: opts.reviewerVariant || undefined },
    fix: { ...turn, prompt: "prompts/fix.md", model: opts.fixModel || undefined, variant: opts.fixVariant || undefined },
    maxCycles: opts.maxCycles,
    approvalGate: opts.approvalGates.post_reviewer
      ? { gate: "post_reviewer", artifact: "reviewer-verdict.md", message: REVIEW_GATE_MESSAGE }
      : undefined,
    messages: REVIEW_MESSAGES,
  });
  if (loop.rejected) return { success: false, summary: `Rejected: ${loop.verdict}` };
  // `output_var: review`: what the PR prompt renders as `{{review.*}}`.
  const review = { approved: loop.verdict === "APPROVED", cycles: loop.cycles };

  // ── pr ────────────────────────────────────────────────────────────────────
  await phaseNote(ctx, "pr", "start", PR_MESSAGES);
  const pr = await ctx.agent("pr", {
    prompt: "prompts/pr.md",
    model: opts.prModel || undefined,
    variant: opts.prVariant || undefined,
    access: "repo-write",
    deferPhaseRecord: true,
    vars: { review, autonomyMerge: { ...opts.autonomyMerge } },
  });
  if (!pr.success) {
    await phaseNote(ctx, "pr", "failure", PR_MESSAGES);
    return failed("pr", pr);
  }
  await phaseNote(ctx, "pr", "success", PR_MESSAGES, undefined, "phase");
  // A failed fix still reaches the PR ("Proceeding to PR with known issues"),
  // but, as in the YAML run, the failed turn fails the run: no terminal marker.
  if (loop.fixFailed) return { success: false, summary: `reviewer fix cycle ${loop.cycles} failed` };
  const prNumber = await postPrLink(ctx, "pr", pr.output);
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
  // The YAML's phase labels, the context phase dropped (`stepsFromPhases`).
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
  // Verbatim from the YAML: the router still reads the YAML copy until the cut-over.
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
  run: (ctx) => run(ctx),
});
