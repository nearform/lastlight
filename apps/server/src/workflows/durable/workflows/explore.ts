/**
 * `explore` on the durable engine (#435 Phase 2).
 *
 * The YAML (`workflows/explore.yaml`) has five phases:
 * - `phase_0`, `type: context`: a dashboard marker, no step, no checklist row.
 * - `read_context`: clones the repo and writes `explore-context.md`
 *   (`prompts/explore-read.md`); its output is `{{baseline}}`.
 * - `socratic`: a reply-gated `generic_loop` (`prompts/explore-ask.md`), up to
 *   8 rounds until a round's output contains `READY`. Between rounds the
 *   round's question and the gate message go out as a note beside the
 *   checklist, the step shows `awaiting`, and the run parks until a human
 *   replies (a plain issue comment or Slack thread message: the router's
 *   reply-gate short-circuit → `explore-reply` → `DurableResponder.reply`).
 *   A soft failure is retried once, then ends the loop as if complete.
 * - `synthesize`: the spec (`prompts/explore-synthesize.md`), `{{spec}}`.
 * - `publish`: posts it (`prompts/explore-publish.md`); its output is the
 *   step's done note, and `set_phase: complete` the ledger's terminal marker.
 *
 * The Q&A. The YAML engine keeps it in `scratch.socratic.qa`, appended by the
 * dispatcher on each reply as `{ question, answer, sender, at }` (the question
 * is the round's whole output), and both prompts read `{{scratch.socratic.qa}}`
 * (rendered as JSON). Here it is the loop's typed `exchanges`, passed to each
 * round and to `synthesize` as the var `scratch: { socratic: { qa } }`, so the
 * prompts render it byte for byte the same; absent until the first reply, as
 * on the YAML path. `sender` and `at` come from the reply's decision.
 *
 * Mirrored quirks of the YAML loop: it gates after round 8 too (its gate has
 * no last-round check), so that answer reaches `synthesize`; running out of
 * rounds marks `socratic` failed but the run continues to `synthesize`.
 *
 * Deviation: `{{baseline}}` is kept for every round and for `synthesize`. A
 * YAML run loses it at the first reply (a resumed run's dedup-skipped
 * `read_context` re-exposes no output: the documented `phaseOutputs` caveat).
 *
 * The YAML says a Slack run publishes to `EXPLORE_DEFAULT_REPO`: the prompt
 * tells the agent to read that from its own environment, and neither engine
 * injects it, so nothing here reads config for it.
 *
 * Models follow `resolveModelVariant`: each phase's `{{models.<key>}}`
 * template, else `models.<phase name>`, else the default; the YAML declares no
 * `variant:`, so variants are `variants.<phase name>`, else the default.
 */

import { z } from "zod";
import { defineWorkflow, iterate } from "lastlight-workflow-engine/durable";
import type { IterateExchange, Json, WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "./config-view.js";
import { phaseNote, postPrLink, type PhaseMessages } from "../lib/phase-notes.js";

export const options = z.object({
  /** `read_context`'s model; empty = the executor's default. */
  model: z.string().default(""),
  /** `read_context`'s reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
  /** Every `socratic` round's model. */
  askModel: z.string().default(""),
  askVariant: z.string().default(""),
  /** `synthesize`'s model. */
  synthModel: z.string().default(""),
  synthVariant: z.string().default(""),
  /** `publish`'s model. */
  publishModel: z.string().default(""),
  publishVariant: z.string().default(""),
});

export type ExploreOptions = z.output<typeof options>;

export function configLayer(cfg: DurableConfigView): Partial<ExploreOptions> {
  // Each call names the YAML phase's template key and phase name: the YAML
  // engine's fallback chain (`modelFor` / `variantFor`, config-view.ts).
  return {
    model: modelFor(cfg, "explore", "read_context"),
    variant: variantFor(cfg, undefined, "read_context"),
    askModel: modelFor(cfg, "explore", "socratic"),
    askVariant: variantFor(cfg, undefined, "socratic"),
    synthModel: modelFor(cfg, "architect", "synthesize"),
    synthVariant: variantFor(cfg, undefined, "synthesize"),
    publishModel: modelFor(cfg, "executor", "publish"),
    publishVariant: variantFor(cfg, undefined, "publish"),
  };
}

/** The `socratic` loop's YAML `max_iterations`. */
export const MAX_ROUNDS = 8;

/** The `read_context` phase's YAML `messages`. */
export const READ_MESSAGES: PhaseMessages = {
  onStart: "Cloning `{{owner}}/{{repo}}` and reading the codebase...",
  onSuccess:
    "{{#if externalizeArtifacts}}Context doc ready — [explore-context.md]({{artifactUrl explore-context.md}}){{/if}}{{#if !externalizeArtifacts}}Context doc written to `{{issueDir}}/explore-context.md` (local to this run — set `buildAssets.location: server` to get a viewable/editable link).{{/if}}",
};

/** The `socratic` loop's YAML `gate_message`. */
export const GATE_MESSAGE =
  "{{#if externalizeArtifacts}}_You can view or edit the research context doc I'm working from here: [explore-context.md]({{artifactUrl explore-context.md}})._\n" +
  "{{/if}}_Just reply to this thread with your answers — no need to @mention me. I'll keep going until we have enough to write this up._\n" +
  "_Say `we're done` at any point to jump straight to the spec draft._\n";

/** The `synthesize` phase's YAML `messages`. */
export const SYNTH_MESSAGES: PhaseMessages = { onStart: "Writing up the spec from our conversation..." };

/** The `publish` phase's YAML `messages` (`on_success` is `{{publishResult}}`, posted as a var). */
export const PUBLISH_MESSAGES: PhaseMessages = {
  onStart: "Publishing the spec...",
  onSuccess: "{{publishResult}}",
  onFailure: "Failed to publish the spec — see the logs for details.",
};

/** One entry of the YAML's `scratch.socratic.qa`, in its key order. */
export interface SocraticQa {
  question: string;
  answer: string;
  sender: string;
  at: string;
}

/** The Q&A so far, as the dispatcher appends it on each reply. */
export function socraticQa(exchanges: readonly IterateExchange[]): SocraticQa[] {
  return exchanges.map((e) => ({
    question: e.output,
    answer: e.decision.reply ?? "",
    sender: e.decision.by ?? "unknown",
    at: e.decision.at ?? "",
  }));
}

/** The prompts' `{{scratch.socratic.qa}}`, absent until the first reply. */
function scratchVar(exchanges: readonly IterateExchange[]): Record<string, Json> {
  return exchanges.length ? { scratch: { socratic: { qa: socraticQa(exchanges) as unknown as Json } } } : {};
}

export async function run(ctx: WorkflowContext<ExploreOptions>, opts: ExploreOptions = ctx.options): Promise<WorkflowOutcome> {
  await phaseNote(ctx, "read_context", "start", READ_MESSAGES);
  const read = await ctx.agent("read_context", {
    prompt: "prompts/explore-read.md",
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "issues-write",
    unrestrictedEgress: true,
    webSearch: true,
  });
  if (!read.success) {
    await phaseNote(ctx, "read_context", "failure", READ_MESSAGES);
    // The chain is `all_success`: every later phase is trigger-rule skipped.
    await phaseNote(ctx, "socratic", "skipped");
    await phaseNote(ctx, "synthesize", "skipped");
    await phaseNote(ctx, "publish", "skipped");
    return { success: false, summary: read.error || `read_context failed (${read.stopReason ?? "unknown"})` };
  }
  await phaseNote(ctx, "read_context", "success", READ_MESSAGES);
  const baseline = read.output;

  await phaseNote(ctx, "socratic", "start");
  const loop = await iterate(ctx, {
    name: "socratic",
    maxIterations: MAX_ROUNDS,
    agent: ({ iteration, exchanges }) => ({
      prompt: "prompts/explore-ask.md",
      model: opts.askModel || undefined,
      variant: opts.askVariant || undefined,
      access: "issues-write",
      unrestrictedEgress: true,
      webSearch: true,
      vars: { baseline, iteration, maxIterations: MAX_ROUNDS, ...scratchVar(exchanges) },
    }),
    until: (output) => output.includes("READY"),
    onSoftFailure: { retries: 1, then: "complete" },
    gate: {
      kind: "reply",
      step: "socratic",
      afterLastRound: true,
      // The round's question, then the gate message (the YAML reply gate's note).
      message: ({ iteration, maxIterations, output }) =>
        [output.trim(), ctx.render(GATE_MESSAGE, { iteration, maxIterations }).trim()].filter(Boolean).join("\n\n---\n\n"),
    },
  });
  if (loop.failed) {
    await phaseNote(ctx, "socratic", "failure");
    await phaseNote(ctx, "synthesize", "skipped");
    await phaseNote(ctx, "publish", "skipped");
    const reason = loop.last?.success === false ? loop.last.error : loop.exchanges.at(-1)?.decision.reason;
    return { success: false, summary: reason || "socratic failed" };
  }
  if (loop.completed) {
    await phaseNote(ctx, "socratic", "success");
  } else {
    // Out of rounds without READY: the step fails, but the loop node still
    // succeeds, so the run goes on to `synthesize` (the YAML loop's rule).
    await phaseNote(ctx, "socratic", "failure");
  }

  await phaseNote(ctx, "synthesize", "start", SYNTH_MESSAGES);
  const synth = await ctx.agent("synthesize", {
    prompt: "prompts/explore-synthesize.md",
    model: opts.synthModel || undefined,
    variant: opts.synthVariant || undefined,
    access: "issues-write",
    unrestrictedEgress: true,
    webSearch: true,
    vars: { baseline, ...scratchVar(loop.exchanges) },
  });
  if (!synth.success) {
    await phaseNote(ctx, "synthesize", "failure", SYNTH_MESSAGES);
    await phaseNote(ctx, "publish", "skipped");
    return { success: false, summary: synth.error || `synthesize failed (${synth.stopReason ?? "unknown"})` };
  }
  await phaseNote(ctx, "synthesize", "success", SYNTH_MESSAGES);

  await phaseNote(ctx, "publish", "start", PUBLISH_MESSAGES);
  const publish = await ctx.agent("publish", {
    prompt: "prompts/explore-publish.md",
    model: opts.publishModel || undefined,
    variant: opts.publishVariant || undefined,
    access: "issues-write",
    vars: { baseline, spec: synth.output },
  });
  if (!publish.success) {
    await phaseNote(ctx, "publish", "failure", PUBLISH_MESSAGES);
    return { success: false, summary: publish.error || `publish failed (${publish.stopReason ?? "unknown"})` };
  }
  // `on_success: "{{publishResult}}"`: the output as a var, never the template.
  await phaseNote(ctx, "publish", "success", PUBLISH_MESSAGES, { publishResult: publish.output });
  const prNumber = await postPrLink(ctx, "publish", publish.output);
  return { success: true, summary: "Spec published", terminalPhase: "complete", ...(prNumber ? { prNumber } : {}) };
}

export const definition = defineWorkflow({
  name: "explore",
  version: "1",
  description:
    "Socratic idea-shaping loop: read the issue or thread, ask clarifying questions in a reply-gated loop until the shape is clear, then synthesize a spec and publish it — as a comment for GitHub runs, or as a new issue in EXPLORE_DEFAULT_REPO for Slack runs.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run", enrichIssueThread: true },
  // The YAML's phase labels, context phases dropped (`stepsFromPhases`).
  checklist: {
    steps: [
      { key: "read_context", label: "Read existing context" },
      { key: "socratic", label: "Socratic questioning" },
      { key: "synthesize", label: "Synthesize spec" },
      { key: "publish", label: "Publish spec" },
    ],
  },
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
  classification: {
    intent: "explore",
    description:
      'EXPLORE — The user wants help shaping an idea BEFORE writing code: "help me think through X", "brainstorm Y", "spec this out", "explore an idea for Z". A bare "explore" / "explore this" / "let\'s explore" is also EXPLORE — especially as a reply on an existing issue (ISSUE TITLE present), where the implicit object is the issue\'s idea. EXPLORE = shape the idea / write a spec; BUILD = write the code now.\n',
    examples: [
      '"explore adding webhooks to cliftonc/drizby" → INTENT: EXPLORE, REPO: cliftonc/drizby, ISSUE: NONE, REASON: NONE',
      '"explore" with ISSUE TITLE "Feature: Allow configuration of otel endpoints" → INTENT: EXPLORE, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"explore this" with ISSUE TITLE "Add webhook support" → INTENT: EXPLORE, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  chat: {
    trigger: "explore owner/repo",
    summary: "Shape an idea into a spec before any code is written",
    deflect: ["help me think through <idea>", "brainstorm <idea>", "spec this out"],
  },
  run: (ctx) => run(ctx),
});
