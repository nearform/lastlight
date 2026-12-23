/**
 * `explore` on the durable engine (#435 Phase 2).
 *
 * Four phases:
 * - `read_context`: clones the repo and writes `explore-context.md`
 *   (`prompts/explore-read.md`); its output is `{{baseline}}`.
 * - `socratic`: a reply-gated `iterate` loop (`prompts/explore-ask.md`), up to
 *   8 rounds until a round's output contains `READY`. Between rounds the
 *   round's question and the gate message go out as a note beside the
 *   checklist, the step shows `awaiting`, and the run parks until a human
 *   replies (a plain issue comment or Slack thread message: the router's
 *   reply-gate short-circuit → `explore-reply` → `DurableResponder.reply`).
 *   A soft failure is retried once, then ends the loop as if complete.
 * - `synthesize`: the spec (`prompts/explore-synthesize.md`), `{{spec}}`.
 * - `publish`: reads the spec back (`prompts/explore-publish.md`); its output
 *   is the spec, which the harness posts (`PUBLISH_SPEC_EFFECT` on GitHub,
 *   `JIRA_POST_EFFECT` on Jira), and the ledger's terminal marker is
 *   `complete`.
 *
 * Every turn runs with a `read` GitHub token: the issue, its thread and every
 * reply are text anyone can write, and three turns have open egress. Only the
 * harness posts.
 *
 * The Q&A is the loop's typed `exchanges` (`{ question, answer, sender, at }`,
 * the question being the round's whole output), passed to each round and to
 * `synthesize` as the var `scratch: { socratic: { qa } }`, which both prompts
 * render as `{{scratch.socratic.qa}}` (JSON); absent until the first reply.
 * `sender` and `at` come from the reply's decision.
 *
 * Loop quirks kept from the deleted YAML: it gates after round 8 too (no
 * last-round check), so that answer reaches `synthesize`; running out of
 * rounds marks `socratic` failed but the run continues to `synthesize`.
 *
 * `{{baseline}}` is kept for every round and for `synthesize`.
 *
 * A Slack run publishes a new issue in `explore.defaultRepo` (env
 * `EXPLORE_DEFAULT_REPO`, frozen into the options at dispatch by
 * `configLayer`), else in the run's own repo; the repo must be managed.
 *
 * Models (`modelFor`): each phase's `models.<key>`, else `models.<phase
 * name>`, else the default; variants are `variants.<phase name>`, else the
 * default.
 */

import { z } from "zod";
import { defineWorkflow, iterate } from "lastlight-workflow-engine/durable";
import type { IterateExchange, Json, WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  modelFor,
  phase,
  phaseNote,
  turnFailed,
  variantFor,
  type DurableConfigView,
  type PhaseMessages,
  oneExplorationPerTicket,
  slackRepoTarget,
  isJiraRun,
  JIRA_POST_EFFECT,
  PUBLISH_SPEC_EFFECT,
  type JiraPostResult,
  type PublishSpecResult,
} from "lastlight-core/workflows";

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
  /** `explore.defaultRepo`: where a Slack run files its spec (`owner/name`); empty = unset. */
  defaultRepo: z.string().default(""),
});

export type ExploreOptions = z.output<typeof options>;

export function configLayer(cfg: DurableConfigView): Partial<ExploreOptions> {
  // Each call names the step's model key and step name: the fallback chain
  // in `modelFor` / `variantFor` (config-view.ts).
  return {
    model: modelFor(cfg, "explore", "read_context"),
    variant: variantFor(cfg, undefined, "read_context"),
    askModel: modelFor(cfg, "explore", "socratic"),
    askVariant: variantFor(cfg, undefined, "socratic"),
    synthModel: modelFor(cfg, "architect", "synthesize"),
    synthVariant: variantFor(cfg, undefined, "synthesize"),
    publishModel: modelFor(cfg, "executor", "publish"),
    publishVariant: variantFor(cfg, undefined, "publish"),
    defaultRepo: cfg.exploreDefaultRepo ?? "",
  };
}

/** The `socratic` loop's YAML `max_iterations`. */
export const MAX_ROUNDS = 8;

/** The `read_context` phase's messages. */
export const READ_MESSAGES: PhaseMessages = {
  onStart: "Cloning `{{owner}}/{{repo}}` and reading the codebase...",
  onSuccess:
    "{{#if externalizeArtifacts}}Context doc ready — [explore-context.md]({{artifactUrl explore-context.md}}){{/if}}{{#if !externalizeArtifacts}}Context doc written to `{{issueDir}}/explore-context.md` (local to this run — set `buildAssets.location: server` to get a viewable/editable link).{{/if}}",
};

/** The `socratic` loop's YAML `gate_message`. */
export const GATE_MESSAGE =
  "{{#if externalizeArtifacts}}_You can view or edit the research context doc I'm working from here: [explore-context.md]({{artifactUrl explore-context.md}})._\n" +
  // On Jira an answer must keep the mention Jira adds to a reply (#501): one
  // without it is taken as meant for someone else.
  "{{/if}}{{#if jira}}_Reply in this thread with your answers, keeping the mention Jira adds. I'll keep going until we have enough to write this up._\n{{/if}}" +
  "{{#if !jira}}_Just reply to this thread with your answers — no need to @mention me. I'll keep going until we have enough to write this up._\n{{/if}}" +
  "_Say `we're done` at any point to jump straight to the spec draft._\n";

/** The `synthesize` phase's messages. */
export const SYNTH_MESSAGES: PhaseMessages = { onStart: "Writing up the spec from our conversation..." };

/** The `publish` phase's messages (`on_success` is `{{publishResult}}`, posted as a var). */
export const PUBLISH_MESSAGES: PhaseMessages = {
  onStart: "Publishing the spec...",
  onSuccess: "{{publishResult}}",
  onFailure: "Failed to publish the spec — see the logs for details.",
};

/** A GitHub or Slack run's note when the spec couldn't be posted. */
export const SPEC_NOT_POSTED = "I've written the spec, but couldn't post it — see the logs for details.";

/** A Jira run's closing note in the exploration's thread, linking the spec posted top-level (#501, 2b). */
export const JIRA_SPEC_POSTED = "Thanks — that's everything I needed. I've written it up as a spec and posted it on the ticket: [the spec]({{url}}).";
/** The same note when the spec couldn't be posted. */
export const JIRA_SPEC_NOT_POSTED = "I've written the spec, but couldn't post it on the ticket — see the logs for details.";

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
  const read = await phase(ctx, "read_context", READ_MESSAGES, () =>
    ctx.agent("read_context", {
      prompt: "prompts/explore-read.md",
      model: opts.model || undefined,
      variant: opts.variant || undefined,
      access: "read",
      unrestrictedEgress: true,
      webSearch: true,
    }),
  );
  if (!read.success) {
    // The chain is `all_success`: every later phase is trigger-rule skipped.
    await phaseNote(ctx, "socratic", "skipped");
    await phaseNote(ctx, "synthesize", "skipped");
    await phaseNote(ctx, "publish", "skipped");
    return turnFailed("read_context", read);
  }
  const baseline = read.output;

  await phaseNote(ctx, "socratic", "start");
  const loop = await iterate(ctx, {
    name: "socratic",
    maxIterations: MAX_ROUNDS,
    agent: ({ iteration, exchanges }) => ({
      prompt: "prompts/explore-ask.md",
      model: opts.askModel || undefined,
      variant: opts.askVariant || undefined,
      access: "read",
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

  const synth = await phase(ctx, "synthesize", SYNTH_MESSAGES, () =>
    ctx.agent("synthesize", {
      prompt: "prompts/explore-synthesize.md",
      model: opts.synthModel || undefined,
      variant: opts.synthVariant || undefined,
      access: "read",
      unrestrictedEgress: true,
      webSearch: true,
      vars: { baseline, ...scratchVar(loop.exchanges) },
    }),
  );
  if (!synth.success) {
    await phaseNote(ctx, "publish", "skipped");
    return turnFailed("synthesize", synth);
  }

  const publish = await phase(
    ctx,
    "publish",
    PUBLISH_MESSAGES,
    () =>
      ctx.agent("publish", {
        prompt: "prompts/explore-publish.md",
        model: opts.publishModel || undefined,
        variant: opts.publishVariant || undefined,
        access: "read",
        vars: { baseline, spec: synth.output },
      }),
    // Its output is the spec itself, posted below, not a line to show.
    { vars: () => ({ publishResult: "Spec written." }) },
  );
  if (!publish.success) return turnFailed("publish", publish);
  if (isJiraRun(ctx.vars)) return publishOnTicket(ctx, publish.output);
  return publishOnGitHub(ctx, publish.output, opts);
}

/**
 * Where the harness posts the spec on GitHub: a comment on the run's issue,
 * or, for a Slack run (even one that names an issue) or a run with no issue,
 * a new issue in `explore.defaultRepo`, else the run's own repo.
 */
function publishTarget(ctx: WorkflowContext<ExploreOptions>, opts: ExploreOptions): Record<string, Json> {
  const issue = typeof ctx.vars.issueNumber === "number" && ctx.vars.issueNumber > 0;
  const slack = typeof ctx.vars.triggerId === "string" && ctx.vars.triggerId.startsWith("slack:");
  if (issue && !slack) return {};
  return { newIssueRepo: opts.defaultRepo || `${String(ctx.vars.owner ?? "")}/${String(ctx.vars.repo ?? "")}` };
}

/** A GitHub or Slack run's spec, posted by the harness; its link is the step's done note. */
async function publishOnGitHub(ctx: WorkflowContext<ExploreOptions>, spec: string, opts: ExploreOptions): Promise<WorkflowOutcome> {
  const result = (await ctx.effect<Json>("publish:post-spec", PUBLISH_SPEC_EFFECT, {
    markdown: spec.trim(),
    ...publishTarget(ctx, opts),
  })) as unknown as PublishSpecResult;
  if (!result.ok) {
    await ctx.notify("publish:not-posted", SPEC_NOT_POSTED, {}, { step: "publish", status: "failed" });
    return { success: false, summary: `Couldn't post the spec: ${result.error}` };
  }
  await ctx.notify("publish:posted", "**Spec published:** {{url}}", { url: result.url }, { step: "publish", status: "done" });
  return { success: true, summary: "Spec published", terminalPhase: "complete" };
}

/**
 * A Jira run's spec: posted top-level on the ticket, as the deliverable
 * someone scanning it wants, then a closing note in the exploration's thread
 * linking to it. If it can't be posted, the note says so and the run fails at
 * publish.
 */
async function publishOnTicket(ctx: WorkflowContext<ExploreOptions>, spec: string): Promise<WorkflowOutcome> {
  const result = (await ctx.effect<Json>("publish:post-spec", JIRA_POST_EFFECT, { markdown: spec.trim() })) as unknown as JiraPostResult;
  if (!result.ok) {
    await ctx.notify("publish:not-posted", JIRA_SPEC_NOT_POSTED, {}, { step: "publish", status: "failed" });
    return { success: false, summary: `Couldn't post the spec on the ticket: ${result.error}` };
  }
  await ctx.notify("publish:posted", "Spec posted on the ticket: [the spec]({{url}})", { url: result.url }, { step: "publish", status: "done" });
  await ctx.notify("publish:closing-note", JIRA_SPEC_POSTED, { url: result.url });
  return { success: true, summary: "Spec published", terminalPhase: "complete" };
}

export const definition = defineWorkflow({
  name: "explore",
  version: "1",
  description:
    "Socratic idea-shaping loop: read the issue or thread, ask clarifying questions in a reply-gated loop until the shape is clear, then synthesize a spec, which the harness publishes — as a comment for GitHub runs, as a new issue in the configured explore.defaultRepo (else the run's repo) for Slack runs, or as a top-level comment on the ticket for Jira runs. Every agent turn is read-only on GitHub.",
  options,
  policy: { gitAccess: "read", workspace: "per-run", enrichIssueThread: true },
  // The retired YAML's phase labels, its context phases dropped.
  checklist: {
    steps: [
      { key: "read_context", label: "Read existing context" },
      { key: "socratic", label: "Socratic questioning" },
      { key: "synthesize", label: "Synthesize spec" },
      { key: "publish", label: "Publish spec" },
    ],
  },
  // What the classifier and router read for this workflow (`catalog.ts`).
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
  on: [
    { intent: "explore", in: ["issue"] },
    // From a Jira mention (#501, 2b): one exploration per ticket at a time.
    { intent: "explore", in: ["jira"], guard: oneExplorationPerTicket },
    {
      intent: "explore",
      in: ["slack"],
      guard: slackRepoTarget({
        missing:
          "I'd love to help explore that idea, but I need to know which repo to work against. " +
          "Could you restate your request and include the repo? For example: " +
          '"let\'s explore adding webhooks to cliftonc/lastlight"',
      }),
    },
  ],
  assets: {
    prompts: [
      "prompts/explore-ask.md",
      "prompts/explore-publish.md",
      "prompts/explore-read.md",
      "prompts/explore-synthesize.md",
    ],
    skills: [],
  },
  run: (ctx) => run(ctx),
});
