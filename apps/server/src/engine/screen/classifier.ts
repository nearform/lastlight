/**
 * LLM-based comment intent classifier.
 *
 * Uses a fast/cheap model (haiku) with no tools to classify whether a
 * GitHub/Slack comment is requesting a code change (build/fix), an idea
 * exploration, a lightweight action (approve/status/…), etc.
 *
 * The main classifier prompt is **composed at runtime**, not hardcoded: a
 * forkable base template (`workflows/prompts/classifier.md`) supplies the
 * framing + disambiguation rules + control categories, and each registered
 * workflow definition contributes its own category via its `classification`
 * block (`src/workflows/catalog.ts`). This lets a deployment fork the base
 * prompt AND add a new routable intent just by adding a workflow (see issue
 * #164; overlay TypeScript workflows are #435 Phase 6). The token→intent vocabulary is derived from the
 * same blocks, so the prompt, the parser, and the router's
 * `workflowByIntent` fallback all read one source of truth.
 */

import { HELPER_MAX_TOKENS, chat as realChat, defaultFastModel as realDefaultFastModel, type ChatFunction } from "../llm.js";
import { loadPromptTemplate } from "../../workflows/loader.js";
import { catalogVersion, listWorkflows } from "../../workflows/catalog.js";
import { intentToken, RESERVED_CONTROL_INTENTS } from "../../workflows/schema.js";
import { logger } from "../../logging/logger.js";

const log = logger("classifier");

/**
 * A classifier intent. The well-known intents the router has bespoke handling
 * for are listed in {@link KNOWN_WORKFLOW_INTENT_ORDER} + {@link RESERVED_CONTROL_INTENTS},
 * but the runtime type is open: a workflow can introduce a new intent (e.g.
 * `incident`) via its `classification` block, and the router routes it via the
 * `workflowByIntent` fallback.
 */
export type CommentIntent = string;

export interface ClassificationResult {
  intent: CommentIntent;
  /** Repository mentioned in the message, if any (e.g. "cliftonc/lastlight"). */
  repo?: string;
  /** Issue or PR number mentioned, if any. */
  issueNumber?: number;
  /** Reason given for a reject intent. */
  reason?: string;
  /** The resolved `provider/model` the classifier used (set in `explain` mode
   *  only) — so introspection can show exactly what ran, incl. on a fallback. */
  model?: string;
}

/** Optional surrounding context for a comment classification. */
export interface ClassifierContext {
  /** Title of the issue/PR the comment is on (when applicable). */
  issueTitle?: string;
  /** True when the comment is on a PR rather than an issue. */
  isPullRequest?: boolean;
  /**
   * Login of the PR's author, when the comment is on a PR. Lets the classifier
   * recognise a dependency-update PR (`dependabot[bot]` / `renovate[bot]`) that
   * a maintainer is asking the bot to handle — the router supplies it (and
   * `checksState`) only for dependency-authored PRs.
   */
  prAuthor?: string;
  /**
   * The PR's current check conclusion (`passing` / `failing` / `pending` /
   * `none`), when known. The disambiguator between DEPENDABOTPRMERGE (green) and
   * DEPENDABOTCIFIX (red) for an otherwise-ambiguous "@bot can you look at this?"
   * on a dependency PR.
   */
  checksState?: string;
}

export interface ClassifierOptions {
  model?: string;
  chat?: ChatFunction;
  defaultFastModel?: (taskType?: string) => string;
  /**
   * Test/introspection only: ask the model to fill `REASON` with a
   * one-sentence justification for the chosen INTENT (not only for REJECT).
   * Off in production, so classifier output + token cost are unchanged; the
   * Event Router Playground sets it to surface the model's reasoning.
   */
  explain?: boolean;
}

// ── prompt composition ───────────────────────────────────────────────────────

/**
 * Canonical order the well-known workflow categories appear in — matches the
 * historical hardcoded prompt so composition is a no-op diff for the shipped
 * workflows. Unknown/overlay intents sort after these, alphabetically.
 */
const KNOWN_WORKFLOW_INTENT_ORDER = [
  "build",
  "explore",
  "question",
  "triage",
  "review",
  "security",
  "verify",
  "qa-test",
  "demo",
];

/**
 * Position of an intent in the canonical order above; unknown/overlay intents
 * sort last. Exported so the chat prompt (`engine/chat/chat-prompt.ts`) presents
 * workflows in the same order the classifier does, from one list rather than two.
 */
export function intentOrderIndex(intent: string | undefined): number {
  if (intent === undefined) return KNOWN_WORKFLOW_INTENT_ORDER.length;
  const i = KNOWN_WORKFLOW_INTENT_ORDER.indexOf(intent);
  return i === -1 ? KNOWN_WORKFLOW_INTENT_ORDER.length : i;
}

/**
 * The intents the router has bespoke, context-dependent handling for (a workflow
 * intent handled by an explicit router branch, or a harness control intent).
 * The router's `workflowByIntent` fallback fires ONLY for intents *outside*
 * this set — i.e. a genuinely new intent an overlay workflow introduced — so the
 * established routing of the well-known intents (e.g. `explore` is a no-op on a
 * PR → `pr-comment`) is never disturbed.
 */
export const WELL_KNOWN_INTENTS: ReadonlySet<string> = new Set<string>([
  ...KNOWN_WORKFLOW_INTENT_ORDER,
  ...RESERVED_CONTROL_INTENTS,
]);

/**
 * Intents that are reachable ONLY from a GitHub event, and which the Slack
 * fallback must therefore refuse.
 *
 * Both dependency workflows are `pr_scoped` and reach their real dispatch path
 * (`handlePrFix`) through `context.prNumber`. On GitHub that arrives from the
 * event; the Slack branches only ever set `issueNumber`. They are deliberately
 * OUTSIDE `WELL_KNOWN_INTENTS` — the GitHub comment ladder routes them through
 * `fallbackWorkflowForIntent` and depends on it — so on a Slack message the
 * same fallback happily returned them and dispatched past the PR-fix path with
 * no PR at all.
 *
 * A separate set rather than a `WELL_KNOWN_INTENTS` entry because the two
 * questions differ by SURFACE: "does the router branch on this?" is per-route,
 * and answering it globally broke GitHub to fix Slack. Consulted only by the
 * router's `message` case, which routes these to chat instead — chat can tell
 * the user to go and comment on the PR.
 */
export const GITHUB_ONLY_INTENTS: ReadonlySet<string> = new Set<string>([
  "dependabot-ci-fix",
  "dependabot-pr-merge",
]);

interface ClassifierState {
  /** Catalog version (assets + registered workflows) this was assembled at, for cheap staleness checks. */
  version: string;
  /** The fully-composed classifier system prompt. */
  prompt: string;
  /** UPPER prompt token → intent string (control intents + workflow intents). */
  tokenToIntent: Map<string, string>;
}

let cachedState: ClassifierState | undefined;

/** Force a rebuild of the composed prompt (used by tests). */
export function resetClassifierPromptCache(): void {
  cachedState = undefined;
}

function assembleClassifier(): ClassifierState {
  const base = loadPromptTemplate("prompts/classifier.md");

  const blocks = listWorkflows()
    .map((w) => w.classification)
    .filter((c): c is NonNullable<typeof c> => !!c)
    .sort(
      (a, b) => intentOrderIndex(a.intent) - intentOrderIndex(b.intent) || a.intent.localeCompare(b.intent),
    );

  const categories = blocks.map((b) => b.description.replace(/\s+$/, "")).join("\n");
  const examples = blocks.flatMap((b) => b.examples ?? []).join("\n");
  const intentTokens = [
    ...blocks.map((b) => intentToken(b.intent)),
    ...RESERVED_CONTROL_INTENTS.map((i) => intentToken(i)),
  ].join("|");

  // Function replacers so a `$` in category/example text isn't treated as a
  // String.replace special pattern.
  const prompt = base
    .replace("{{categories}}", () => categories)
    .replace("{{examples}}", () => examples)
    .replace("{{intentTokens}}", () => intentTokens);

  const tokenToIntent = new Map<string, string>();
  for (const i of RESERVED_CONTROL_INTENTS) tokenToIntent.set(intentToken(i), i);
  for (const b of blocks) tokenToIntent.set(intentToken(b.intent), b.intent);

  return { version: catalogVersion(), prompt, tokenToIntent };
}

function classifierState(): ClassifierState {
  if (!cachedState || cachedState.version !== catalogVersion()) {
    cachedState = assembleClassifier();
  }
  return cachedState;
}

/** The composed classifier system prompt (framing + all categories + format). */
export function buildClassifierPrompt(): string {
  return classifierState().prompt;
}

// ── repo/issue extraction ────────────────────────────────────────────────────

/**
 * Extract owner/repo and optional issue/PR number from any github.com URL
 * in the text. Belt-and-suspenders for the LLM — if the classifier forgets
 * to normalize a URL to owner/name, this fallback still recovers the repo.
 * Returns undefined when no github.com URL is present.
 */
export function extractGithubRefFromText(
  text: string,
): { repo: string; issueNumber?: number } | undefined {
  // URL with /issues/N or /pull/N — capture the number too
  const withNumber = text.match(
    /github\.com\/([\w-]+)\/([\w.-]+?)\/(?:issues|pull)\/(\d+)\b/i,
  );
  if (withNumber) {
    return {
      repo: `${withNumber[1]}/${cleanRepoName(withNumber[2])}`,
      issueNumber: parseInt(withNumber[3], 10),
    };
  }
  // Bare repo URL — stop at next slash / whitespace / query / fragment, then
  // strip trailing sentence punctuation and any .git suffix.
  const bare = text.match(/github\.com\/([\w-]+)\/([\w.-]+?)(?=[\s/?#,]|$)/i);
  if (bare) {
    return { repo: `${bare[1]}/${cleanRepoName(bare[2])}` };
  }
  return undefined;
}

function cleanRepoName(name: string): string {
  // Repo names don't end in punctuation; a trailing `.` or `,` is sentence
  // punctuation that leaked into the match.
  return name.replace(/[.,]+$/, "").replace(/\.git$/i, "");
}

/**
 * Classify whether a newly-opened issue is a pure question (wants an answer)
 * versus a work item (wants a code change). Delegates to the main composed
 * classifier — `answer.yaml` owns the QUESTION category — and maps the result:
 * `question` intent → true (route to the answer workflow), anything else →
 * false (route to triage, the safe default). `classifyComment` swallows its own
 * errors and returns `chat`, so a transient failure lands on WORK/triage.
 */
export async function classifyIssueIntent(
  title: string,
  body: string,
  options: ClassifierOptions = {},
): Promise<boolean> {
  const combined = `${title}\n\n${body}`.trim();
  const { intent } = await classifyComment(combined, { issueTitle: title }, options);
  return intent === "question";
}

const ADDS_INFO_PROMPT_PATH = "prompts/classify-adds-info.md";

/**
 * Decide whether a reporter's comment adds substantive information that should
 * re-open triage of the issue (vs. social noise like "thanks"). Used by the
 * router to gate reporter-driven re-triage on issues that haven't entered a
 * build yet.
 *
 * Falls back to `false` (NOISE → no re-triage) on any error — leaving the
 * comment ignored, which matches the pre-existing behaviour for plain replies.
 */
export async function classifyCommentAddsInfo(
  commentBody: string,
  context: ClassifierContext = {},
  options: ClassifierOptions = {},
): Promise<boolean> {
  try {
    const chat = options.chat ?? realChat;
    const defaultFastModel = options.defaultFastModel ?? realDefaultFastModel;
    const userPrompt = context.issueTitle
      ? `ISSUE TITLE: ${context.issueTitle}\n\nCOMMENT: ${commentBody}`
      : `COMMENT: ${commentBody}`;
    const output = await chat(
      options.model ?? defaultFastModel("classifier"),
      [
        { role: "system", content: loadPromptTemplate(ADDS_INFO_PROMPT_PATH) },
        { role: "user", content: userPrompt },
      ],
      { maxTokens: HELPER_MAX_TOKENS },
    );
    return /\bADDS_INFO\b/i.test(output);
  } catch (err: any) {
    log.error("Error classifying comment info", { err });
    return false;
  }
}

/**
 * Classify a GitHub/Slack comment's intent and extract a repo reference.
 * Falls back to intent=chat on any error (safe default).
 */
export async function classifyComment(
  commentBody: string,
  context?: ClassifierContext,
  options: string | ClassifierOptions = {},
): Promise<ClassificationResult> {
  const explain = typeof options !== "string" && !!options.explain;
  let resolvedModel = "";
  try {
    // Compose the context header from whatever the router supplied. `prAuthor`
    // + `checksState` are present only for a dependency-authored PR comment, and
    // are what let the classifier pick DEPENDABOTCIFIX (red) vs DEPENDABOTPRMERGE
    // (green) for an ambiguous "can you look at this?".
    const contextLines: string[] = [];
    if (context?.issueTitle) contextLines.push(`ISSUE TITLE: ${context.issueTitle}`);
    if (context?.prAuthor) contextLines.push(`PR AUTHOR: ${context.prAuthor}`);
    if (context?.checksState) contextLines.push(`PR CHECKS: ${context.checksState}`);
    const resolvedOptions = typeof options === "string" ? { model: options } : options;
    // Introspection-only: append one instruction so the model justifies its
    // INTENT choice in REASON (which the parser below already lifts for every
    // intent). Never set in production, so the cached system prompt — and thus
    // the prompt cache — is untouched.
    const explainLine = resolvedOptions.explain
      ? "\n\nAlso fill REASON with a one-sentence justification for the chosen INTENT (not only for REJECT)."
      : "";
    const userPrompt = (contextLines.length
      ? `Classify this comment (replying on an existing ${context?.isPullRequest ? "PR" : "issue"}):\n\n${contextLines.join("\n")}\n\nCOMMENT: ${commentBody}`
      : `Classify this comment:\n\n${commentBody}`) + explainLine;

    const chat = resolvedOptions.chat ?? realChat;
    const defaultFastModel = resolvedOptions.defaultFastModel ?? realDefaultFastModel;
    resolvedModel = resolvedOptions.model ?? defaultFastModel("classifier");
    const { prompt, tokenToIntent } = classifierState();
    const output = await chat(
      resolvedModel,
      [
        { role: "system", content: prompt },
        { role: "user", content: userPrompt },
      ],
      { maxTokens: HELPER_MAX_TOKENS },
    );

    const upper = output.trim().toUpperCase();

    // Match INTENT line, mapping the emitted token back to an intent via the
    // dynamically-composed vocabulary. Unknown token → chat (safe default).
    const intentMatch = upper.match(/INTENT:\s*(\w+)/);
    const intent: CommentIntent = intentMatch
      ? (tokenToIntent.get(intentMatch[1]) ?? "chat")
      : "chat";

    // Extract repo from "REPO: owner/name" line. If the classifier didn't
    // emit one (e.g. the user pasted a full github.com URL and the model
    // left REPO as NONE), recover it from the raw message.
    const repoMatch = output.match(/REPO:\s*([\w-]+\/[\w.-]+)/i);
    const issueMatch = output.match(/ISSUE:\s*(\d+)/i);
    let repo = repoMatch?.[1];
    let issueNumber = issueMatch ? parseInt(issueMatch[1], 10) : undefined;
    if (!repo) {
      const fallback = extractGithubRefFromText(commentBody);
      if (fallback) {
        repo = fallback.repo;
        if (issueNumber === undefined && fallback.issueNumber !== undefined) {
          issueNumber = fallback.issueNumber;
        }
      }
    }

    // Extract reject reason
    const reasonMatch = output.match(/REASON:\s*(.+)/i);
    let reason = reasonMatch && reasonMatch[1].trim().toUpperCase() !== "NONE"
      ? reasonMatch[1].trim()
      : undefined;

    // When no INTENT line parsed, the model returned empty or malformed output
    // (e.g. a reasoning model whose token budget was consumed by hidden
    // reasoning before it emitted anything) and the parser silently defaults to
    // `chat`.
    //
    // That default is indistinguishable from a correctly-classified question:
    // on a PR `chat` falls through to `pr-comment`, on an issue it routes to
    // `ignore`. So a wholly dead classifier looks exactly like a quiet day, and
    // one ran that way in production unnoticed. The `explain` copy below is
    // introspection-only, but the WARNING is not — a fallback this consequential
    // has to leave a trace on the route it actually ran.
    if (!intentMatch) {
      log.warn(
        "No parseable INTENT — defaulting to chat. If this repeats, the model is " +
          "returning nothing: raise HELPER_MAX_TOKENS or pin models.classifier to a model " +
          "that answers within it",
        { model: resolvedModel, raw: output.slice(0, 160) },
      );
    }
    if (explain && !intentMatch) {
      reason = `classifier returned no parseable INTENT — the model output was empty or malformed (raw: ${JSON.stringify(
        output.slice(0, 160),
      )}). A reasoning model with a small max-tokens budget can exhaust it on hidden reasoning before emitting output.`;
    }

    return explain
      ? { intent, repo, issueNumber, reason, model: resolvedModel }
      : { intent, repo, issueNumber, reason };
  } catch (err: any) {
    log.error("Error classifying comment", { err });
    // Fail-safe: an error must never launch a workflow, so default to chat.
    // In introspection/`explain` mode, though, surface the error (and which
    // model it tried) in `reason` — otherwise a failed LLM call (e.g. a missing
    // provider key, or a fallback to a model with no key) is indistinguishable
    // from a genuine chat classification, exactly the confusion the Event Router
    // Playground needs to avoid.
    return explain
      ? {
          intent: "chat",
          reason: `classifier error (fell back to chat): ${err.message}`,
          model: resolvedModel || undefined,
        }
      : { intent: "chat" };
  }
}
