/**
 * How each template var goes into an AGENT PROMPT — the one list.
 *
 * The prompt renderer (`renderPrompt`, and the durable engine's
 * `services.promptValue`) wraps every `{{key}}` value in untrusted-content
 * markers ({@link wrapUntrusted}) unless the key is classified here as one of:
 *
 *  - `trusted`: a value the harness makes, with a FORMAT it must match (an
 *    integer, a 40-hex sha, a GitHub owner/repo name, a strict git ref, a
 *    harness path, a fixed enum, a harness URL, …). A value that fails its
 *    format is wrapped like untrusted text, and logged at debug.
 *  - `harness-composed`: a block the harness builds out of its own text plus
 *    embedded untrusted text. The BUILDER wraps the untrusted parts inside
 *    (`buildContextSnapshot` wraps the title, comment and body), so the
 *    renderer leaves the block alone rather than wrapping harness text.
 *  - `untrusted`: known untrusted text (issue / PR / comment text, agent
 *    output, CI output, labels, paths). Listed so the CI classification test
 *    (`tests/engine/prompt-vars.test.ts`) knows the key was considered.
 *
 * A key on none of these lists is wrapped at run time (the default). The test
 * walks every `{{key}}` in `workflows/prompts/**` and fails on a key that is
 * not classified here, so a new var is a decision, not an accident.
 *
 * Only agent prompts go through this: commands, gate / notify messages and
 * `ctx.render` render values as they are.
 */
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import { isDependencyImpact } from "lastlight-shared/config-types";
import { logger } from "../../logging/logger.js";
import { wrapUntrusted } from "./untrusted.js";

const log = logger("prompt-vars");

/** A format check for a trusted value's text. */
export type PromptVarFormat = (text: string) => boolean;

const re = (pattern: RegExp): PromptVarFormat => (text) => pattern.test(text);
const oneOf = (...values: string[]): PromptVarFormat => (text) => values.includes(text);

/** A GitHub user or organisation login. */
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** A GitHub repository name (not `.` / `..`). */
const GITHUB_REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export function isGithubOwner(text: string): boolean {
  return GITHUB_OWNER.test(text);
}

export function isGithubRepo(text: string): boolean {
  return GITHUB_REPO.test(text);
}

/** A GitHub login as the harness names a requester: a user or a `name[bot]`. */
export function isGithubLogin(text: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(text);
}

/**
 * A strict git ref name: the allowed ref characters only (letters, digits,
 * `.`, `_`, `/`, `-`), no spaces or newlines, and none of the shapes
 * `git check-ref-format` refuses (`..`, `//`, a leading `-` / `/` / `.`, a
 * trailing `/` / `.` / `.lock`). A fork's branch name is author-chosen, so a
 * name outside this is wrapped rather than trusted.
 */
export function isStrictGitRef(text: string): boolean {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(text)) return false;
  if (/^[-/.]/.test(text) || /[/.]$/.test(text) || text.endsWith(".lock")) return false;
  if (text.includes("..") || text.includes("//") || text.includes("/.")) return false;
  return true;
}

/** `owner/repo`. */
function isOwnerRepo(text: string): boolean {
  const [owner, repo, ...rest] = text.split("/");
  return rest.length === 0 && owner !== undefined && repo !== undefined && isGithubOwner(owner) && isGithubRepo(repo);
}

/** A run's handoff dir, `artifactIssueDir`: `.lastlight/<key>` or `../.lastlight/<key>`. */
const ISSUE_DIR = /^(?:\.\.\/)?\.lastlight\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,120}$/;
/** A harness-made relative path (`.git/lastlight-notes`): plain segments, no traversal. */
const HARNESS_PATH = (text: string): boolean =>
  /^[A-Za-z0-9._/-]{1,200}$/.test(text) && !text.split("/").some((seg) => seg === "" || seg === "..");
/** A harness-made URL: http(s), no whitespace, quotes, angle brackets or backticks. */
const HARNESS_URL = re(/^https?:\/\/[^\s"'<>`]{1,500}$/);
const INTEGER = re(/^-?\d{1,15}$/);
const BOOLEAN = oneOf("true", "false");
const SHA = re(/^[0-9a-f]{40}$/i);
/** `#42` or a Jira key `KAN-7`. */
const SUBJECT_REF = /(?:#\d{1,12}|[A-Z][A-Z0-9_]{0,30}-\d{1,12})/;
/**
 * A decision reason the harness writes (`pr-decisions.ts`): a lower-case
 * token, optionally `: ` and one line of harness text. One line, no backticks
 * or angle brackets.
 */
const HARNESS_REASON = re(/^[a-z][a-z-]{0,60}(?::[^\r\n`<>]{0,400})?$/);
/** A config label / single-line config string. */
const CONFIG_TEXT = re(/^[A-Za-z0-9 _.:/@-]{1,100}$/);
const CHECKS_STATE = oneOf("passing", "failing", "pending", "none");
/** A GitHub review state (`lastBotReview.state`). */
const REVIEW_STATE = oneOf("APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING");

export type PromptVarClass =
  | { kind: "trusted"; format: PromptVarFormat }
  | { kind: "harness-composed"; builder: string }
  | { kind: "untrusted" };

const trusted = (format: PromptVarFormat): PromptVarClass => ({ kind: "trusted", format });
const composed = (builder: string): PromptVarClass => ({ kind: "harness-composed", builder });
const untrusted: PromptVarClass = { kind: "untrusted" };

/**
 * The classification of every template var a prompt may render. Keys are the
 * full dotted path as written in the template (`gate.timeoutSeconds`).
 */
export const PROMPT_VARS: Readonly<Record<string, PromptVarClass>> = {
  // ── trusted, with a format ──────────────────────────────────────────────
  owner: trusted(re(GITHUB_OWNER)),
  repo: trusted(re(GITHUB_REPO)),
  defaultRepo: trusted(isOwnerRepo),
  newIssueRepo: trusted(isOwnerRepo),
  issueNumber: trusted(INTEGER),
  prNumber: trusted(INTEGER),
  fixCycle: trusted(INTEGER),
  iteration: trusted(INTEGER),
  maxIterations: trusted(INTEGER),
  attempt: trusted(INTEGER),
  maxAttempts: trusted(INTEGER),
  flakyDeferrals: trusted(INTEGER),
  maxFlakyDeferrals: trusted(INTEGER),
  settledCheckCount: trusted(INTEGER),
  "gate.timeoutSeconds": trusted(INTEGER),
  "gate.maxTimeoutSeconds": trusted(INTEGER),
  "gate.phaseTimeoutSeconds": trusted(INTEGER),
  "timeouts.agentSeconds": trusted(INTEGER),
  "timeouts.commandSeconds": trusted(INTEGER),
  "timeouts.untilBashSeconds": trusted(INTEGER),
  "fix.maxAttempts": trusted(INTEGER),
  "dependencies.minSettledChecks": trusted(INTEGER),
  "dependencies.requireSettledChecks": trusted(BOOLEAN),
  "dependencies.autoMergeMaxImpact": trusted((t) => isDependencyImpact(t)),
  "review.cycles": trusted(INTEGER),
  "review.approved": trusted(BOOLEAN),
  mayMerge: trusted(BOOLEAN),
  headSha: trusted(SHA),
  priorReviewSha: trusted(SHA),
  // The security scan's anchor, read by the harness from the bot's own summary issue.
  priorScanSha: trusted(SHA),
  priorScanTs: trusted(re(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)),
  priorScanIssueNumber: trusted(INTEGER),
  // Author-chosen on a fork PR: a strict ref or wrapped.
  branch: trusted(isStrictGitRef),
  baseBranch: trusted(isStrictGitRef),
  issueDir: trusted(re(ISSUE_DIR)),
  notesFile: trusted(HARNESS_PATH),
  verifyScript: trusted(HARNESS_PATH),
  taskId: trusted(re(/^[A-Za-z0-9._:-]{1,200}$/)),
  checksState: trusted(CHECKS_STATE),
  baseChecksState: trusted(CHECKS_STATE),
  priorReviewState: trusted(REVIEW_STATE),
  artifactBaseUrl: trusted(HARNESS_URL),
  publicUrl: trusted(HARNESS_URL),
  // The GitHub handle, or on a Jira run the bot's Jira account as a mention
  // token (#639) — the same account-id charset the converter accepts.
  botMention: trusted(re(/^(?:@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?|\[~accountid:[A-Za-z0-9:_-]{1,128}\])$/)),
  sender: trusted(isGithubLogin),
  bootstrapLabel: trusted(CONFIG_TEXT),
  subjectRef: trusted(re(new RegExp(`^${SUBJECT_REF.source}$`))),
  forSubject: trusted(re(new RegExp(`^ for ${SUBJECT_REF.source}$`))),
  reason: trusted(HARNESS_REASON),
  mayMergeReason: trusted(HARNESS_REASON),

  // ── harness-composed blocks: the builder wraps the untrusted parts ─────
  contextSnapshot: composed("buildContextSnapshot (workflows/run-setup.ts)"),
  ciSection: composed("renderContext (engine/pr-decisions.ts)"),
  priorNotes: composed("renderPrNotes (engine/pr-notes.ts)"),
  subjectLink: composed("subjectVars (workflows/subject-vars.ts)"),
  riskRulesJson: composed("renderContext (engine/pr-decisions.ts): operator config"),
  // Substituted by their own module, never by the renderer; listed so the
  // classification test accepts the prompts that carry them.
  categories: composed("assembleClassifier (engine/screen/classifier.ts)"),
  examples: composed("assembleClassifier (engine/screen/classifier.ts)"),
  intentTokens: composed("assembleClassifier (engine/screen/classifier.ts)"),
  workflowTriggers: composed("chatSystemSuffix (engine/chat/chat-prompt.ts)"),
  triggerList: composed("chatSystemSuffix (engine/chat/chat-prompt.ts)"),

  // ── known untrusted: always wrapped ─────────────────────────────────────
  issueTitle: untrusted,
  issueBody: untrusted,
  issueLabels: untrusted,
  commentBody: untrusted,
  combinedContext: untrusted,
  jira: untrusted,
  prTitle: untrusted,
  prBody: untrusted,
  prLabels: untrusted,
  prIntent: untrusted,
  priorDiscussion: untrusted,
  priorLedger: untrusted,
  priorReviewBody: untrusted,
  priorReviewJson: untrusted,
  priorAttempts: untrusted,
  pathsSinceLastReview: untrusted,
  failedChecks: untrusted,
  reviewerNote: untrusted,
  previousOutput: untrusted,
  // Agent output from an earlier step: the agent read untrusted text.
  baseline: untrusted,
  spec: untrusted,
  verifyResult: untrusted,
  verifyBrowserResult: untrusted,
  qaResult: untrusted,
  qaBrowserResult: untrusted,
  siteMerge: untrusted,
  "phaseOutputs.diagnosis": untrusted,
  "phaseOutputs.siteMerge": untrusted,
  "scratch.socratic.qa": untrusted,
};

export function classifyPromptVar(key: string): PromptVarClass | undefined {
  return Object.hasOwn(PROMPT_VARS, key) ? PROMPT_VARS[key] : undefined;
}

/**
 * One `{{key}}` value as it goes into an agent prompt: as is when the key is
 * trusted and the value matches its format, or a harness-composed block;
 * wrapped in untrusted-content markers otherwise. `text` is the renderer's
 * default rendering of `value` (objects as JSON).
 */
export function renderPromptValue(key: string, _value: unknown, text: string): string {
  if (text === "") return text;
  const cls = classifyPromptVar(key);
  if (cls?.kind === "harness-composed") return text;
  if (cls?.kind === "trusted") {
    if (cls.format(text)) return text;
    log.debug("trusted prompt var failed its format; wrapped as untrusted", { key });
  } else if (!cls) {
    log.debug("unclassified prompt var; wrapped as untrusted", { key });
  }
  return wrapUntrusted(text, { source: `var:${key}` });
}

/** Render an agent prompt template: {@link renderTemplate} with {@link renderPromptValue}. */
export function renderPrompt(template: string, ctx: Record<string, unknown>): string {
  return renderTemplate(template, ctx as unknown as TemplateContext, { value: renderPromptValue });
}
