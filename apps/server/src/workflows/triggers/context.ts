/**
 * The context a matched workflow is dispatched with (#435 Phase 6, slice 2e).
 *
 * One table, reproducing exactly what each branch of the old router built:
 * the keys a run's vars, trigger id, dedup and workspace key read, and the
 * `_routeKey`s the dispatcher still acts on (`github.pr_fix` → `handlePrFix`,
 * `github.issue_build` / `slack.build` → `handleBuild`, `github.issue_labeled`
 * → the stage gate). The shapes differ per branch on purpose (a Slack `build`
 * has no `triggerId`, a `security-review` gets only `{ repo, sender, source }`,
 * a Slack `review` sets `prNumber = issueNumber`); unifying them would change
 * trigger ids and is out of scope. `tests/engine/router-golden.test.ts` pins
 * every shape.
 *
 * A guard's own `context` (`_stage`, `_retry`, `{ mode, commentBody }`) is
 * merged over the row's shape by the router.
 *
 * Must never import `workflows/catalog.ts` or the classifier (see `./guard.ts`).
 */

import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { EventEnvelope } from "../../connectors/types.js";

type Ctx = Record<string, unknown>;

/**
 * The `_routeKey`s the dispatcher hands to a built-in handler — `github.pr_fix`
 * (`handlePrFix`), `github.issue_build` / `slack.build` (`handleBuild`) — are
 * set only for the workflows those handlers run: the PR-fix family
 * (`policy.prFixShaped`) and `build` (or a fork of either, which keeps the
 * name). An overlay workflow on `command: "retry"` or `intent: "build"` gets a
 * neutral key and the default dispatch path instead.
 */
const takesPrFix = (w: WorkflowDefinition | undefined) => w === undefined || w.policy.prFixShaped === true;
const takesBuild = (w: WorkflowDefinition | undefined) => w === undefined || w.name === "build";

/** `_routeKey` for an intent a PR comment names explicitly. */
const PR_INTENT_KEYS: Readonly<Record<string, string>> = {
  build: "github.pr_fix",
  review: "github.pr_review",
  verify: "github.verify",
  "qa-test": "github.qa_test",
  demo: "github.demo",
};

/** `_routeKey` for an intent an issue comment names explicitly. */
const ISSUE_INTENT_KEYS: Readonly<Record<string, string>> = {
  build: "github.issue_build",
  explore: "github.issue_explore",
  verify: "github.verify",
  "qa-test": "github.qa_test",
  demo: "github.demo",
};

/** Slack intents whose run reports to the thread with no `_routeKey`. */
const SLACK_THREAD_INTENTS = new Set(["verify", "qa-test", "demo", "explore", "question"]);

/** A Slack thread's identity, resolved once by the router. */
export interface SlackThread {
  triggerId?: string;
  channelId?: string;
  threadId?: string;
}

/** What a Jira ticket route carries besides its text (the router builds it once). */
export type JiraBase = Ctx;

/** How an intent matcher took the request: by naming it, as the `"*"` fallback, or as a `"*"` claim. */
export type IntentVia = "named" | "fallback" | "claim";

/** The context for an event matcher's dispatch. */
export function eventContext(e: EventEnvelope): Ctx {
  switch (e.type) {
    case "issue.opened":
      return { repo: e.repo, issueNumber: e.issueNumber, title: e.title, body: e.body, sender: e.sender, labels: e.labels };
    case "issue.reopened":
      return { repo: e.repo, issueNumber: e.issueNumber, title: e.title, body: e.body, sender: e.sender, reopened: true };
    case "issue.labeled":
      return {
        _routeKey: "github.issue_labeled",
        _addedLabel: e.addedLabel,
        // Load-bearing downstream: the stage gate reads it for the
        // already-built asymmetry (a BOT re-label is a hard skip, a HUMAN
        // re-label an explicit retry).
        _senderIsBot: e.senderIsBot,
        repo: e.repo,
        issueNumber: e.issueNumber,
        title: e.title,
        body: e.body,
        sender: e.sender,
        labels: e.labels,
      };
    case "pr.opened":
    case "pr.synchronize":
    case "pr.reopened":
      return {
        _routeKey: `github.pr_${e.type.split(".")[1]}`,
        repo: e.repo,
        prNumber: e.prNumber,
        title: e.title,
        body: e.body,
        sender: e.sender,
        labels: e.labels,
      };
    case "pr.checks_settled":
      return { ...prSubject(e, "github.pr_checks_settled"), headSha: e.headSha };
    case "pr.labeled":
      return prSubject(e, "github.pr_labeled");
    case "pr.review_requested":
      return prSubject(e, "github.pr_review_requested");
    case "pr.checks_failed":
    case "pr.checks_passed":
      return {
        repo: e.repo,
        prNumber: e.prNumber,
        title: e.title,
        body: e.body,
        sender: e.sender,
        author: e.issueAuthor,
        labels: e.labels,
        headSha: e.headSha,
      };
    case "comment.created":
      return {
        repo: e.repo,
        issueNumber: e.issueNumber,
        ...(e.prNumber ? { prNumber: e.prNumber } : {}),
        title: e.title,
        sender: e.sender,
        commentBody: e.body,
      };
    default:
      return { repo: e.repo, issueNumber: e.issueNumber, title: e.title, body: e.body, sender: e.sender };
  }
}

function prSubject(e: EventEnvelope, routeKey: string): Ctx {
  return {
    _routeKey: routeKey,
    repo: e.repo,
    prNumber: e.prNumber,
    issueNumber: e.issueNumber,
    title: e.title,
    body: e.body,
    sender: e.sender,
    labels: e.labels,
  };
}

/** The context for a typed `@bot <verb>` command. `rest` is the text after the verb. */
export function commandContext(e: EventEnvelope, verb: string, rest: string, workflow?: WorkflowDefinition): Ctx {
  if (verb === "retry" && takesPrFix(workflow)) {
    return {
      _routeKey: "github.pr_fix",
      repo: e.repo,
      prNumber: e.prNumber,
      issueNumber: e.issueNumber,
      title: e.title,
      body: e.body,
      sender: e.sender,
      commentBody: e.body,
    };
  }
  if (verb === "security-review") return { repo: e.repo, sender: e.sender, source: e.source };
  // verify / qa-test / demo and every overlay verb: the text after the verb is
  // the claim, the target or the notes; the whole comment when there is none.
  return {
    repo: e.repo,
    issueNumber: e.issueNumber,
    ...(e.prNumber ? { prNumber: e.prNumber } : {}),
    title: e.title,
    sender: e.sender,
    commentBody: rest.trim() || e.body,
  };
}

/**
 * The context for a classified GitHub comment. `commentBody` is the comment,
 * flag-prefixed when the screener flagged it.
 */
export function githubIntentContext(
  e: EventEnvelope,
  surface: "issue" | "pr",
  intent: string,
  via: IntentVia,
  commentBody: string,
  workflow?: WorkflowDefinition,
): Ctx {
  const named = (surface === "pr" ? PR_INTENT_KEYS : ISSUE_INTENT_KEYS)[intent];
  const special =
    (named === "github.pr_fix" && !takesPrFix(workflow)) || (named === "github.issue_build" && !takesBuild(workflow));
  const routeKey =
    via === "claim"
      ? undefined
      : via === "fallback"
        ? surface === "pr" ? "github.pr_comment" : "github.issue_comment"
        : (special ? undefined : named) ?? `intent.${intent}`;
  return {
    ...(routeKey ? { _routeKey: routeKey } : {}),
    repo: e.repo,
    ...(surface === "pr" ? { prNumber: e.prNumber } : {}),
    issueNumber: e.issueNumber,
    title: e.title,
    body: e.body,
    sender: e.sender,
    commentBody,
  };
}

/**
 * The context for a classified Slack message. `text` is the message,
 * flag-prefixed when the screener flagged it.
 */
export function slackIntentContext(
  e: EventEnvelope,
  intent: string,
  classified: { repo?: string; issueNumber?: number },
  text: string,
  thread: SlackThread,
  workflow?: WorkflowDefinition,
): Ctx {
  const { repo, issueNumber } = classified;
  switch (intent === "build" && !takesBuild(workflow) ? "" : intent) {
    case "build":
      // The thread is the requester (#501 §10): the run is keyed on the issue
      // (no `slack:` trigger id), and the thread gets the checklist and the
      // approval note with its buttons.
      return {
        _routeKey: "slack.build",
        repo,
        issueNumber,
        sender: e.sender,
        commentBody: text,
        source: e.source,
        channelId: thread.channelId,
        threadId: thread.threadId,
      };
    case "triage":
      return { repo, issueNumber, sender: e.sender, commentBody: text, source: e.source };
    case "review":
      return { repo, prNumber: issueNumber, issueNumber, sender: e.sender, source: e.source };
    case "security":
      return { repo, sender: e.sender, source: e.source };
  }
  return {
    ...(SLACK_THREAD_INTENTS.has(intent) ? {} : { _routeKey: `intent.${intent}` }),
    repo,
    issueNumber,
    sender: e.sender,
    commentBody: text,
    source: e.source,
    triggerId: thread.triggerId,
    channelId: thread.channelId,
    threadId: thread.threadId,
  };
}

/** The context for a classified Jira ticket comment (the ticket in place of the issue). */
export function jiraCommentContext(e: EventEnvelope, base: JiraBase, ticket: string, commentBody: string): Ctx {
  return { ...base, _routeKey: "jira.ticket_comment", title: e.title, body: ticket, commentBody };
}

/**
 * The context for `ticket.labeled`: the same view of the ticket a mention gets
 * (its text and latest comments as `body`), and no `commentBody`, since no
 * comment started the run.
 */
export function jiraLabeledContext(base: JiraBase, title: string | undefined, body: string): Ctx {
  return { ...base, title, body };
}
