import type { EventEnvelope } from "../connectors/types.js";
import { classifyComment, classifyCommentAddsInfo, classifyIssueIntent } from "./screen/classifier.js";
import { screenForInjection, flagPrefix } from "./screen/screen.js";
import { listWorkflows } from "../workflows/catalog.js";
import { getBotName, getDependencyBotLogins, getHoldLabel } from "../config/config.js";
import { jiraThreadRootOf } from "../notify/run-subject.js";
import type { StateDb } from "../state/db.js";
import type { GitHubClient } from "./github/github.js";
import { isDependencyPr } from "../cron/dependabot-discovery.js";
import { holdReply } from "./pr-decisions.js";
import { logger } from "../logging/logger.js";
import { formatTicketContext } from "./jira/ticket-context.js";
import {
  MAINTAINER_ROLES,
  botMatchers,
  managedRepoGate,
  type ResolveRepoPolicy,
} from "../workflows/triggers/policy.js";
import {
  TRIGGER_EVENT_TYPES,
  type IntentMatcher,
  type RequestSurface,
  type TriggerEventType,
  type WorkflowDefinition,
} from "lastlight-workflow-engine/durable";
import { createEventFacts, type EventFacts } from "../workflows/triggers/facts.js";
import type { Guard, GuardCatalog, GuardInput } from "../workflows/triggers/guard.js";
import { candidates, commandVerbs, type Candidate } from "../workflows/triggers/match.js";
import {
  commandContext,
  eventContext,
  githubIntentContext,
  jiraCommentContext,
  jiraLabeledContext,
  slackIntentContext,
  type IntentVia,
  type SlackThread,
} from "../workflows/triggers/context.js";

const log = logger("router");

/** One handler a routed event goes to: an in-process handler or a workflow, and its context. */
export interface HandlerRoute {
  handler: string;
  context: Record<string, unknown>;
}

/**
 * A routing decision (#435 Phase 6, slice 2e). The term for "what processes
 * this event" is `handler`: an in-process handler (chat, status-report,
 * approval-response, …) or a workflow (issue-triage, pr-review, build, …); the
 * dispatcher decides which. Every workflow whose `on:` matchers fit the event
 * and whose guard lets it runs, so `handlers` carries one route per workflow,
 * in catalog name order. The router itself performs no side effects.
 */
export type Routing = (
  | {
      action: "handlers";
      routes: HandlerRoute[];
      /**
       * A reply posted beside the routes: a comment's event matchers routed,
       * and its @-mention path answered (the maintainer gate, "no workflow
       * takes @bot x"). `once` as on the `reply` action.
       */
      reply?: { message: string; once?: string };
    }
  /**
   * `once` makes the reply once-only on a GitHub thread: the dispatcher skips
   * it when the bot already posted the reply with that key there (#534).
   */
  | { action: "reply"; message: string; once?: string }
  | { action: "ignore"; reason: string }
) & {
  /**
   * The workflows whose trigger guard threw while routing this event, on any
   * action (#641). A request one of them would have taken is answered with
   * {@link GUARD_FAILED_REPLY}; an event matcher's failure is otherwise only
   * here and in the log, so a test (or a caller) can see that a workflow was
   * dropped, not just which ones ran.
   */
  guardFailures?: string[];
};

/**
 * The single-handler shorthand: what a caller that forces one handler (the
 * Slack approval buttons, `/api/chat`, tests) passes as the dispatcher's
 * `route`. {@link toRouting} widens it.
 */
export type Route =
  | ({ action: "handler" } & HandlerRoute)
  | { action: "reply"; message: string; once?: string }
  | { action: "ignore"; reason: string };

/** A {@link Route} or a {@link Routing}, as a {@link Routing}. */
export function toRouting(route: Route | Routing): Routing {
  if (route.action !== "handler") return route;
  return { action: "handlers", routes: [{ handler: route.handler, context: route.context }] };
}

const one = (handler: string, context: Record<string, unknown>): Routing => ({
  action: "handlers",
  routes: [{ handler, context }],
});

/** Optional dependencies the router needs to short-circuit paused runs. */
export interface RouterDeps {
  db?: StateDb;
  /**
   * GitHub client, used ONLY to enrich a dependency-PR mention comment with its
   * check state before classification (so "@bot can you look at this?" on a
   * Dependabot/Renovate PR routes to dependabot-ci-fix when red or
   * dependabot-pr-merge when green). Absent → that enrichment is skipped and the
   * comment classifies as normal.
   */
  github?: GitHubClient | null;
  /**
   * Resolve the target repo's `.lastlight/` POLICY layer — the SAME injected
   * seam the dispatcher carries (`DispatchDeps.resolveRepoPolicy`), threaded
   * one level up.
   *
   * Used by exactly one guard: `reviewRequestLabel` (`pr.labeled`), to learn a
   * repo's own `review.requestLabel`. The router is otherwise deliberately
   * operator-only, and that is the right default — routing is the operator's,
   * and a router that resolves repo config on every event is a fetch per event.
   *
   * This one is different because the label is the ONLY way a repo's
   * `on-request` mode can actually be triggered (a GitHub App bot user cannot
   * be picked in the reviewer dropdown), and the shipped operator default is
   * `null` — so every `pr.labeled` event was dropped before any repo layer was
   * resolved, and a key documented as repo-settable on both doc surfaces did
   * nothing (#256). The cost is one CACHED config resolution per `pr.labeled`
   * event: `fetchRepoLayer` memoises per repo for 60 s, so it is a conditional
   * request per repo per minute, far below the `resolvePrState` the guard's
   * hard ignore exists to avoid.
   *
   * Omitted (chat-only wiring, tests) means "no repo layer" — the operator's
   * value alone, which is exactly the old behaviour.
   */
  resolveRepoPolicy?: ResolveRepoPolicy;
}

/**
 * The HOLD, at the subject level — *"Last Light, stay off this."*
 *
 * Locked decision 3 (02-hold-label.md): the hold blocks **every** workflow on
 * **any** subject carrying it, PRs and issues alike. "A label nobody can
 * remember the scope of is a label nobody reaches for."
 *
 * The PR-scoped half of that is enforced at the dispatch gate
 * (`resolveDispatchDisposition`), which is where the cron fan-out and `/api/run`
 * cross too. This is the OTHER half, and it is not redundant with it: the gate
 * only governs the PR-scoped workflows, so without this an `issue-triage` /
 * `issue-comment` / `build` / `explore` / `verify` / `qa-test` on a held
 * subject would run happily — including on a held pull request, since
 * `pr-comment` and friends are not PR-scoped either.
 *
 * A ROUTER-level hard ignore, deliberately, ahead of every matcher: it costs
 * one array lookup on labels the envelope already carries, where deciding it
 * further down would cost a `resolvePrState` per event on a subject we have
 * been told not to touch. That includes `issue.labeled`: the connector fills
 * `labels` from `payload.issue.labels` BEFORE it decides the action, so a held
 * issue is ignored here before the autonomy guard ever sees it.
 *
 * The one thing it is not silent about is a direct instruction. A maintainer who
 * comments `@<bot> …` gets exactly one reply naming the label (locked decision
 * 4) — the hold beats an explicit request, but silently ignoring somebody who
 * asked is worse than refusing them. Every other event type says nothing.
 *
 * Fails OPEN by construction: `labels` is whatever the webhook payload carried
 * (the parent issue's, for a comment), so a label added between the payload and
 * the dispatch is caught by the gate below instead of here.
 */
function holdRoute(envelope: EventEnvelope, bot: ReturnType<typeof botMatchers>): Routing | null {
  // A Jira ticket's labels are the ticket's own (read from the ticket, not the payload).
  if (envelope.source !== "github" && envelope.source !== "jira") return null;
  const label = getHoldLabel();
  if (!label || !(envelope.labels ?? []).includes(label)) return null;
  // An explicit ask, on the event types that carry a person's words. A
  // `pr.review_requested` is an explicit request too, but replying to it would
  // post a comment nobody wrote a comment to get. A `ticket.comment` always
  // mentions the bot — the connector drops any that don't.
  if (
    envelope.type === "ticket.comment" ||
    (envelope.type === "comment.created" && bot.mention.test(envelope.body || ""))
  ) {
    return { action: "reply", message: holdReply(label) };
  }
  const subject = envelope.jira
    ? envelope.jira.key
    : `${envelope.repo ?? "this repo"}#${envelope.issueNumber ?? "?"}`;
  return { action: "ignore", reason: `on-hold: \`${label}\` is applied to ${subject}` };
}

/**
 * For a comment on a dependency-update PR (Dependabot / Renovate), resolve the
 * PR author + check state to feed the classifier. Returns `{}` when the comment
 * isn't on a dependency-authored PR, when no GitHub client is available, or on
 * any fetch error — so classification simply proceeds without the extra signal.
 * `issueAuthor` on a PR comment is the PR opener (the bot), so the predicate
 * needs no fetch; only a match triggers the PR + check-conclusion calls.
 */
async function dependencyPrSignals(
  envelope: EventEnvelope,
  github: GitHubClient | null | undefined,
): Promise<{ prAuthor?: string; checksState?: string }> {
  if (!github || !envelope.prNumber || !envelope.repo) return {};
  if (
    !isDependencyPr(
      { authorLogin: envelope.issueAuthor ?? "", draft: false },
      getDependencyBotLogins(),
    )
  ) {
    return {};
  }
  const [owner, repo] = envelope.repo.split("/");
  if (!owner || !repo) return {};
  try {
    const pr = await github.getPullRequest(owner, repo, envelope.prNumber);
    // A `clean` PR is green with no checks to wait on; otherwise ask the light
    // check-conclusion query (the same signal the red-PR cron uses).
    // `excludeApp`: this conclusion decides which workflow the comment TRIGGERS,
    // so our own in-progress `last-light/review` check must not read as
    // "pending" and route a red PR to neither branch (07 §7.2).
    const checksState =
      pr.mergeable_state === "clean"
        ? "passing"
        : await github.getChecksConclusion(owner, repo, pr.head.sha, {
            excludeApp: getBotName(),
          });
    return { prAuthor: pr.user?.login ?? envelope.issueAuthor, checksState };
  } catch (err) {
    log.warn("Dependency-PR signal fetch failed", { repo: envelope.repo, prNumber: envelope.prNumber, err });
    return {};
  }
}

// ── matching + guards ─────────────────────────────────────────────────────

/** The catalog a guard sees: the enabled definitions this routing reads. */
function guardCatalog(defs: readonly WorkflowDefinition[]): GuardCatalog {
  return {
    byIntent: (intent) => defs.find((d) => d.classification?.intent === intent),
    hasMatcher: (guardName) => defs.some((d) => (d.on ?? []).some((m) => m.guard?.guardName === guardName)),
  };
}

/** Everything one routing shares across its guards. */
interface Scope {
  event: EventEnvelope;
  defs: readonly WorkflowDefinition[];
  deps: RouterDeps;
  facts: EventFacts;
  catalog: GuardCatalog;
  /**
   * The workflows that already run for this event. Shared by every evaluation
   * of one routing (the comment's event matchers AND its mention path), so a
   * workflow runs at most once per event however many of its matchers fit.
   */
  ran: Set<string>;
  /** Every workflow whose guard threw in this routing, for `Routing.guardFailures` (#641). */
  failedGuards: string[];
}

/** What evaluating a set of candidates produced. */
interface Evaluation {
  routes: HandlerRoute[];
  replies: Array<{ message: string; once?: string }>;
  skips: string[];
  /** Workflows whose guard threw (each also in `skips`): a request they'd have taken isn't answered by another (#641). */
  failed?: string[];
  /** The candidates (workflow AND matcher) whose guard threw: which matcher failed decides a request's fate (#641). */
  failedCandidates?: Candidate[];
  /** A candidate's workflow already runs for this event (an earlier evaluation took it). */
  taken?: boolean;
}

const EMPTY: Evaluation = { routes: [], replies: [], skips: [] };

/**
 * Run each candidate's guard, in order, and build the route of every one that
 * runs. A workflow runs at most once per event: once one of its matchers ran
 * (in this evaluation or an earlier one of the same event, `scope.ran`), its
 * later matchers are not evaluated.
 *
 * A guard that throws skips its own candidate only (`guard <name> failed`,
 * logged at error, and named in `failed`): one broken overlay guard must not
 * stop every other workflow reacting to the event. A request the candidate
 * would have taken is then answered honestly, not by another workflow
 * ({@link decideRequest}, #641).
 */
async function evaluate(
  scope: Scope,
  cands: readonly Candidate[],
  request: Pick<GuardInput, "surface" | "intent" | "command" | "classified">,
  contextOf: (c: Candidate) => Record<string, unknown>,
): Promise<Evaluation> {
  const out: Evaluation = { routes: [], replies: [], skips: [] };
  const { ran } = scope;
  for (const c of cands) {
    if (ran.has(c.workflow.name)) {
      out.taken = true;
      continue;
    }
    const guard = c.matcher.guard as Guard | undefined;
    let verdict: Awaited<ReturnType<Guard["evaluate"]>>;
    try {
      verdict = guard
        ? await guard.evaluate({
            event: scope.event,
            workflow: c.workflow,
            ...request,
            deps: scope.deps,
            facts: scope.facts,
            catalog: scope.catalog,
          })
        : { run: true as const, context: undefined };
    } catch (err) {
      log.error("A trigger guard threw; skipping its workflow for this event", {
        workflow: c.workflow.name,
        guard: guard?.guardName,
        type: scope.event.type,
        repo: scope.event.repo,
        err,
      });
      out.skips.push(`guard ${guard?.guardName ?? "(unnamed)"} failed`);
      out.failed = [...(out.failed ?? []), c.workflow.name];
      out.failedCandidates = [...(out.failedCandidates ?? []), c];
      scope.failedGuards.push(c.workflow.name);
      continue;
    }
    if ("reply" in verdict) {
      out.replies.push({ message: verdict.reply, ...(verdict.once ? { once: verdict.once } : {}) });
      continue;
    }
    if (!verdict.run) {
      out.skips.push(verdict.reason);
      continue;
    }
    ran.add(c.workflow.name);
    out.routes.push({ handler: c.workflow.name, context: { ...contextOf(c), ...verdict.context } });
  }
  return out;
}

/**
 * Did a tier answer? A route or a reply — or a matching workflow that already
 * runs for this event, which has the request in hand (a lower tier must not
 * run a second workflow for it).
 */
const handled = (e: Evaluation) => e.routes.length > 0 || e.replies.length > 0 || e.taken === true;

function merge(a: Evaluation, b: Evaluation): Evaluation {
  const failed = [...(a.failed ?? []), ...(b.failed ?? [])];
  return {
    routes: [...a.routes, ...b.routes],
    replies: [...a.replies, ...b.replies],
    skips: [...a.skips, ...b.skips],
    ...(failed.length ? { failed } : {}),
  };
}

/**
 * Classified requests by tier: a `claim` that runs or replies suppresses the
 * normal and fallback matchers; a `fallback` runs only when nothing else ran
 * or replied. A tier where a workflow whose matcher NAMES the intent had its
 * guard throw stops there (#641): the request was that workflow's, so a lower
 * tier must not answer it as something else (`build` failing over to
 * `issue-comment` answered "build this" as a question). A wildcard's failure
 * doesn't stop the tiers: a `*` claim takes requests that are mostly another
 * workflow's.
 */
async function evaluateIntent(
  scope: Scope,
  intent: string,
  surface: RequestSurface,
  request: Pick<GuardInput, "classified">,
  contextOf: (c: Candidate<IntentMatcher>, via: IntentVia) => Record<string, unknown>,
): Promise<Evaluation> {
  const all = candidates(scope.defs, { kind: "intent", intent, surface }) as Candidate<IntentMatcher>[];
  const tiers: Array<[IntentVia, Candidate<IntentMatcher>[]]> = [
    ["claim", all.filter((c) => c.matcher.tier === "claim")],
    ["named", all.filter((c) => c.matcher.tier === undefined)],
    ["fallback", all.filter((c) => c.matcher.tier === "fallback")],
  ];
  // The request is a workflow's own when its matcher names the intent; a
  // wildcard (`*`, security-feedback's claim) takes requests that are mostly
  // someone else's, so its failure mustn't decide them (#641).
  const names = (m: IntentMatcher) => (Array.isArray(m.intent) ? m.intent.includes(intent) : m.intent === intent);
  let skipped: string[] = [];
  for (const [via, cands] of tiers) {
    const e = await evaluate(scope, cands, { surface, intent, ...request }, (c) =>
      contextOf(c as Candidate<IntentMatcher>, via),
    );
    if (handled(e)) return e;
    skipped = [...skipped, ...e.skips];
    // By the matcher that failed, not the workflow: one with both a `*` and a
    // named matcher whose wildcard guard threw is no failure of the request's own.
    const own = (e.failedCandidates ?? []).filter((c) => names(c.matcher as IntentMatcher)).map((c) => c.workflow.name);
    if (own.length) return { ...EMPTY, skips: skipped, failed: own };
  }
  // Nothing answered, and no failed guard was the request's own: the surface's
  // usual fallback applies (chat, Jira's "not available", an ignore). A
  // wildcard's failure stays in `Routing.guardFailures` and the log.
  return { ...EMPTY, skips: skipped };
}

/** What a person is told when the workflow their request was for couldn't be started (#641). */
export const GUARD_FAILED_REPLY = "I couldn't start that just now. Please try again in a moment.";

/**
 * {@link decide} for a request (a typed command, a classified intent): when
 * nothing ran or replied because a workflow's guard threw, the person is told
 * it failed and that trying again may work, rather than nothing (a command
 * used to be ignored silently) or another workflow's answer.
 */
function decideRequest(e: Evaluation, none: string): Routing {
  if (!handled(e) && e.failed?.length) return { action: "reply", message: GUARD_FAILED_REPLY };
  return decide(e, none);
}

/**
 * The routing an evaluation adds up to: every route that runs; else the first
 * reply (catalog name order); else an ignore carrying the skip reason (a
 * single guard's reason verbatim), or `none` when no guard spoke.
 */
function decide(e: Evaluation, none: string): Routing {
  if (e.routes.length > 0) return { action: "handlers", routes: e.routes };
  if (e.replies.length > 0) return { action: "reply", ...e.replies[0] };
  const reasons = [...new Set(e.skips)];
  return { action: "ignore", reason: reasons.length > 0 ? reasons.join("; ") : none };
}

const noneReacts = (type: string) => `no workflow reacts to ${type}`;

/** The routing as returned: with the guards that threw on the way (`guardFailures`), and logged. */
function logRouting(envelope: EventEnvelope, routed: Routing, scope: Scope): Routing {
  const routing: Routing = scope.failedGuards.length ? { ...routed, guardFailures: [...new Set(scope.failedGuards)] } : routed;
  if (routing.action === "handlers") {
    log.info("Event routed", {
      type: envelope.type,
      repo: envelope.repo,
      issueNumber: envelope.issueNumber,
      prNumber: envelope.prNumber,
      handlers: routing.routes.map((r) => r.handler),
    });
  }
  return routing;
}

// ── the router ────────────────────────────────────────────────────────────

/**
 * Event routing (#435 Phase 6, slice 2e). Normalise the event, run the global
 * gates (the hold; the reply gates; per surface: Jira's ticket + managed repo,
 * GitHub's mention → maintainer → `approve` / `reject`, Slack's control
 * intents), compute the event's facts (dependency-PR signals, classify + screen
 * in parallel, the memoised issue/comment classifiers), find every workflow
 * whose `on:` matchers fit (`candidates`), run their guards, and build each
 * route's context (`context.ts`). Nothing matching: Slack → chat, Jira → a
 * refusal, GitHub → ignore. Returns a decision only; the dispatcher performs
 * the side effects.
 */
export async function routeEvent(envelope: EventEnvelope, deps: RouterDeps = {}): Promise<Routing> {
  const bot = botMatchers(getBotName());
  // The HOLD, before everything else — see `holdRoute`. Above even the reply
  // gates and re-triage: "stay off this" has no carve-outs, or it is not a hold.
  const held = holdRoute(envelope, bot);
  if (held) return held;

  const defs = listWorkflows();
  const scope: Scope = {
    event: envelope,
    defs,
    deps,
    ran: new Set(),
    failedGuards: [],
    catalog: guardCatalog(defs),
    facts: createEventFacts(envelope, {
      issueIntent: classifyIssueIntent,
      commentAddsInfo: classifyCommentAddsInfo,
    }),
  };

  switch (envelope.type) {
    case "comment.created":
      return logRouting(envelope, await routeComment(scope, bot), scope);
    case "message":
      return logRouting(envelope, await routeMessage(scope), scope);
    case "ticket.labeled":
    case "ticket.comment":
      return logRouting(envelope, await routeJiraTicket(scope), scope);
    case "pr_review.submitted":
    case "pr_review_comment.created":
      return { action: "ignore", reason: "PR review events not yet handled" };
  }
  if (!(TRIGGER_EVENT_TYPES as readonly string[]).includes(envelope.type)) {
    return { action: "ignore", reason: `unhandled event type: ${envelope.type}` };
  }
  const type = envelope.type as TriggerEventType;
  const { cands, skips } = withoutBotLabelWrites(
    envelope,
    candidates(defs, { kind: "event", type, addedLabel: envelope.addedLabel }),
  );
  const e = await evaluate(scope, cands, {}, () => eventContext(envelope));
  return logRouting(envelope, decide({ ...e, skips: [...skips, ...e.skips] }, noneReacts(type)), scope);
}

const LABEL_EVENT_TYPES: ReadonlySet<string> = new Set(["issue.labeled", "pr.labeled"]);

/**
 * A label the BOT added (the connector lets a bot's `issues.labeled` through
 * for the autonomy pipeline, and its `pull_request.labeled` for review
 * requests) reaches only GUARDED label matchers. An unguarded overlay
 * `{ event: "issue.labeled", label: "x" }` would otherwise fire on the bot's
 * own label writes, and a workflow that labels re-triggers itself. A guard
 * opts in by handling `senderIsBot` itself (every built-in label matcher is
 * guarded: `autonomyStage`, `reviewRequestLabel`).
 */
function withoutBotLabelWrites(
  envelope: EventEnvelope,
  cands: Candidate[],
): { cands: Candidate[]; skips: string[] } {
  if (!envelope.senderIsBot || !LABEL_EVENT_TYPES.has(envelope.type)) return { cands, skips: [] };
  const kept = cands.filter((c) => c.matcher.guard !== undefined);
  const dropped = cands.length - kept.length;
  return {
    cands: kept,
    skips: dropped > 0 ? [`a bot added label ${envelope.addedLabel ?? "(none)"}; unguarded label triggers ignore bot label writes`] : [],
  };
}

/**
 * A GitHub issue or PR comment. Event matchers first (reporter re-triage sits
 * above the mention gate: reporters answering won't @-mention and usually
 * aren't maintainers), then the @-mention path: the maintainer gate, the
 * harness's own `approve` / `reject`, one typed command, else classification.
 */
async function routeComment(scope: Scope, bot: ReturnType<typeof botMatchers>): Promise<Routing> {
  const { event: envelope, deps, defs } = scope;

  // Reply-gate short-circuit: if a paused socratic explore run is waiting for
  // a free-form message on this issue, feed the comment body through without
  // requiring an @mention, so plain replies resume the conversation
  // naturally. Only the issue's author or a maintainer answers it, as only a
  // maintainer could start the run; anyone else's comment routes as usual and
  // leaves the gate waiting.
  const mayAnswerGate =
    MAINTAINER_ROLES.has(envelope.authorAssociation || "") ||
    (!!envelope.issueAuthor && envelope.sender.toLowerCase() === envelope.issueAuthor.toLowerCase());
  if (deps.db && envelope.issueNumber && mayAnswerGate) {
    const triggerId = `${envelope.repo}#${envelope.issueNumber}`;
    const pendingReply = await deps.db.approvals.getPendingReplyGateByTrigger(triggerId);
    if (pendingReply) {
      return one("explore-reply", {
        repo: envelope.repo,
        issueNumber: envelope.issueNumber,
        sender: envelope.sender,
        reply: envelope.body,
        workflowRunId: pendingReply.workflowRunId,
      });
    }
  }

  const onEvent = await evaluate(
    scope,
    candidates(defs, { kind: "event", type: "comment.created" }),
    {},
    () => eventContext(envelope),
  );
  // What the comment's event matchers decided stands beside the @-mention
  // path's answer: its routes are added, and its reply (the maintainer gate,
  // "no workflow takes @bot x") is still posted.
  const withEvent = (r: Routing): Routing => {
    if (onEvent.routes.length === 0) return r;
    if (r.action === "ignore") return { action: "handlers", routes: onEvent.routes };
    if (r.action === "reply") {
      return { action: "handlers", routes: onEvent.routes, reply: { message: r.message, ...(r.once ? { once: r.once } : {}) } };
    }
    return { ...r, routes: [...onEvent.routes, ...r.routes] };
  };

  // Only act on mentions of the configured bot handle
  if (!bot.mention.test(envelope.body)) {
    return withEvent({ action: "ignore", reason: "no bot mention in comment" });
  }

  // The maintainer gate (OWNER, MEMBER, COLLABORATOR) for the ENTIRE @-mention
  // path: approve/reject, every typed command and every classified request sit
  // behind it, so a non-maintainer mentioning the bot gets the canned reply and
  // nothing dispatches. Once per person per thread (#534).
  if (!MAINTAINER_ROLES.has(envelope.authorAssociation || "")) {
    return withEvent({
      action: "reply",
      message:
        `Thanks for the mention, @${envelope.sender}! I only act on requests from this ` +
        `repository's maintainers (owners, members and collaborators), so one of them ` +
        `needs to mention me for me to pick this up.`,
      once: `maintainer-gate:${envelope.sender.toLowerCase()}`,
    });
  }

  // The harness's own gate commands, ahead of every workflow verb.
  const approveMatch = envelope.body.match(bot.command("approve\\b"));
  const rejectMatch = envelope.body.match(bot.command("reject\\b(.*)"));
  // On a PR, `@bot approve` is only a GATE command when a gate is actually
  // waiting. With none, it is a request to approve the PR itself — which the
  // classifier routes to `pr-review`, the one workflow that can post an
  // APPROVE. Answering "No pending approval found." would tell a maintainer the
  // bot cannot do the thing it does on every clean review.
  const prWithoutGate =
    !!envelope.prNumber &&
    !!approveMatch &&
    !!deps.db &&
    !!envelope.issueNumber &&
    !(await deps.db.approvals.getPendingByTrigger(`${envelope.repo}#${envelope.issueNumber}`));
  if ((approveMatch || rejectMatch) && !prWithoutGate) {
    return withEvent(
      one("approval-response", {
        repo: envelope.repo,
        issueNumber: envelope.issueNumber,
        sender: envelope.sender,
        decision: approveMatch ? "approved" : "rejected",
        reason: rejectMatch ? rejectMatch[1].trim() || undefined : undefined,
      }),
    );
  }

  const surface: "issue" | "pr" = envelope.prNumber ? "pr" : "issue";

  // One typed command (`@<bot> <verb> …`): the first verb, in order, that any
  // enabled workflow accepts on this surface and the comment carries. A typed
  // command is an exact instruction, so it is never classified (`retry` in
  // particular must not become a classified `build` → `pr-fix`, a dispatch with
  // no record behind it; 03-retry-intervention.md).
  for (const verb of commandVerbs(defs, surface)) {
    const match = envelope.body.match(bot.command(`${escapeVerb(verb)}\\b([\\s\\S]*)`));
    if (!match) continue;
    const rest = match[1] ?? "";
    const e = await evaluate(
      scope,
      candidates(defs, { kind: "command", verb, surface }),
      { surface, command: { verb, rest } },
      (c) => commandContext(envelope, verb, rest, c.workflow),
    );
    log.info("Command matched", { verb, repo: envelope.repo, by: envelope.sender });
    return withEvent(decideRequest(e, `no workflow takes @${getBotName()} ${verb} here`));
  }

  // For a mention comment on a dependency-update PR (Dependabot / Renovate),
  // hand the classifier the PR author + check state so it can route an
  // ambiguous "@bot can you look at this?" the way the webhooks would: red →
  // dependabot-ci-fix, green → dependabot-pr-merge. Gated on the cheap
  // author/title predicate so ordinary PR comments pay no GitHub call.
  const depSignals = await dependencyPrSignals(envelope, deps.github);

  // Classify intent + screen for injection in parallel: same text, similar
  // latency, so the router waits max(classifier, screener), not their sum.
  const [classification, screen] = await Promise.all([
    classifyComment(envelope.body, {
      issueTitle: envelope.title,
      isPullRequest: !!envelope.prNumber,
      ...depSignals,
    }),
    // The title is the issue/PR author's text and reaches the classifier, so
    // the screener reads it too.
    screenForInjection(envelope.title ? `${envelope.title}\n\n${envelope.body}` : envelope.body),
  ]);
  const { intent } = classification;
  log.info("Comment classified", {
    intent,
    screenerFlagged: screen.flagged,
    screenerReason: screen.flagged ? screen.reason || "no reason" : undefined,
  });

  // When the screener flags, prefix the commentBody with a one-line warning.
  // Downstream agents anchored by agent-context/security.md treat flagged
  // content skeptically. Never refuse — false positives shouldn't break
  // legitimate comments.
  const commentBody = screen.flagged ? `${flagPrefix(screen.reason)}${envelope.body}` : envelope.body;

  const e = await evaluateIntent(scope, intent, surface, { classified: classification }, (c, via) =>
    githubIntentContext(envelope, surface, intent, via, commentBody, c.workflow),
  );
  return withEvent(decideRequest(e, noneReacts("comment.created")));
}

function escapeVerb(verb: string): string {
  return verb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A chat message (Slack, or any messaging connector). Every message is
 * classified (no typed commands); the control intents are the harness's own;
 * anything no workflow takes is chat.
 */
async function routeMessage(scope: Scope): Promise<Routing> {
  const { event: envelope, deps } = scope;
  const text = envelope.body.trim();
  const raw = envelope.raw as Record<string, unknown> | undefined;
  const channelId = raw?.channelId as string | undefined;
  const threadId = raw?.threadId as string | undefined;
  const teamId = (raw?.team as string | undefined) || (raw?.team_id as string | undefined) || "slack";
  const slackTriggerId = channelId && threadId ? `slack:${teamId}:${channelId}:${threadId}` : undefined;

  // Reply-gate short-circuit: if a paused socratic explore run is waiting on
  // this thread, the message is its next reply — above classification so
  // replies don't get mis-read as requests.
  if (deps.db && slackTriggerId) {
    const pendingReply = await deps.db.approvals.getPendingReplyGateByTrigger(slackTriggerId);
    if (pendingReply) {
      return one("explore-reply", {
        sender: envelope.sender,
        reply: text,
        workflowRunId: pendingReply.workflowRunId,
        source: envelope.source,
        triggerId: slackTriggerId,
        channelId,
        threadId,
      });
    }
  }

  // The classifier extracts intent, repo, issue number and reject reason from
  // natural language; the screener runs in parallel (the text reaches chat or
  // a workflow, both of which need the flag annotation).
  const [classification, screen] = await Promise.all([classifyComment(text), screenForInjection(text)]);
  const { intent, repo: classifiedRepo, issueNumber: classifiedIssue, reason: classifiedReason } = classification;
  log.info("Slack message classified", {
    intent,
    repo: classifiedRepo,
    issueNumber: classifiedIssue,
    screenerFlagged: screen.flagged,
    screenerReason: screen.flagged ? screen.reason || "no reason" : undefined,
  });
  const slackText = screen.flagged ? `${flagPrefix(screen.reason)}${text}` : text;
  const chat = one("chat", {
    sessionId: raw?.sessionId,
    message: slackText,
    sender: envelope.sender,
    source: envelope.source,
  });

  switch (intent) {
    case "reset":
      return one("chat-reset", { sessionId: raw?.sessionId, sender: envelope.sender, source: envelope.source });
    case "status":
      return one("status-report", { sender: envelope.sender, source: envelope.source });
    // The thread is the only thing a text `approve` / `reject` names: the
    // dispatcher finds the gate of the run reporting to it.
    case "approve":
      return one("approval-response", {
        sender: envelope.sender,
        decision: "approved",
        source: envelope.source,
        triggerId: slackTriggerId,
        channelId,
        threadId,
      });
    case "reject":
      return one("approval-response", {
        sender: envelope.sender,
        decision: "rejected",
        reason: classifiedReason,
        source: envelope.source,
        triggerId: slackTriggerId,
        channelId,
        threadId,
      });
  }

  const thread: SlackThread = { triggerId: slackTriggerId, channelId, threadId };
  const e = await evaluateIntent(scope, intent, "slack", { classified: classification }, (c) =>
    slackIntentContext(envelope, intent, { repo: classifiedRepo, issueNumber: classifiedIssue }, slackText, thread, c.workflow),
  );
  // A guard that skipped (no repo named, so the classifier likely over-fired on
  // an imperative) lets chat answer; a guard that replied has answered. One
  // that threw doesn't hand the request to chat (#641).
  if (!handled(e) && !e.failed?.length) return chat;
  return decideRequest(e, "");
}

/**
 * A Jira ticket (issue #501, phase 1c), routed like a GitHub issue: the ticket
 * is the subject, so the trigger is `jira:{site}:{KEY}` and the repo is the one
 * the connector mapped from the project/component — the classifier's repo is
 * not consulted. `ticket.labeled` (the trigger label) is an event matcher,
 * unclassified; a comment is classified and reaches the workflows that match
 * its intent `in: ["jira"]` (`issue-comment`: one reply from the shared reply
 * process, with read-only GitHub access on a Jira run, plan §10a). Any other ask gets one
 * comment saying it isn't available from Jira yet.
 */
/**
 * Whether a Jira comment answers the ticket's latest triage: it's in that
 * triage's thread, the ticket has `needs-info`, and no build has started. A
 * lookup that fails says no, and the comment is classified as any other.
 */
async function isTriageAnswer(
  deps: RouterDeps,
  triggerId: string,
  threadRootId: string | undefined,
  labels: readonly string[] | undefined,
): Promise<boolean> {
  if (!deps.db || !threadRootId || !(labels ?? []).includes("needs-info")) return false;
  try {
    const triage = await deps.db.runs.latestForTrigger(["issue-triage"], triggerId);
    if (!triage || jiraThreadRootOf(triage) !== threadRootId) return false;
    return !(await deps.db.runs.hasRunForTrigger(triggerId, "build"));
  } catch (err) {
    log.warn("Couldn't check whether a Jira comment answers its triage; classifying it", { triggerId, err });
    return false;
  }
}

async function routeJiraTicket(scope: Scope): Promise<Routing> {
  const { event: envelope, defs, deps } = scope;
  const jira = envelope.jira;
  if (!jira) return { action: "ignore", reason: `${envelope.type} without a Jira ticket` };
  const gate = managedRepoGate(envelope.repo, `${jira.key} isn't mapped to a repo.`);
  if (!gate.ok) return { action: "reply", message: gate.reply };

  const isComment = envelope.type === "ticket.comment";
  const comment = envelope.body.trim();
  const triggerId = `jira:${jira.site}:${jira.key}`;

  // Every comment needs the mention, an answer to a waiting question included
  // (#501): Jira puts it in a reply to the bot, so leaving it out is
  // deliberate. (The connector drops such comments already; this keeps the
  // rule here too.)
  const bot = botMatchers(getBotName());
  if (isComment && !bot.mention.test(comment)) {
    return { action: "ignore", reason: "comment doesn't mention the bot" };
  }
  // A run waiting for an answer on this ticket (an exploration's question):
  // a comment in that run's thread is the answer, ahead of classification, its
  // leading mention dropped (addressing, not the answer). One elsewhere on the
  // ticket isn't, and is routed as any comment is. A run with no thread
  // (started by the label, its checklist not yet posted) takes any comment.
  if (isComment && deps.db) {
    const pending = await deps.db.approvals.getPendingReplyGateByTrigger(triggerId);
    const waiting = pending ? await deps.db.runs.getRun(pending.workflowRunId) : null;
    if (pending && waiting) {
      const root = jiraThreadRootOf(waiting);
      if (!root || root === jira.threadRootId) {
        return one("explore-reply", {
          repo: gate.repo,
          sender: envelope.sender,
          reply: comment.replace(bot.leadingMention, "").trim() || comment,
          workflowRunId: pending.workflowRunId,
          source: envelope.source,
          triggerId,
        });
      }
    }
  }
  // The harness's own gate commands, as on GitHub: `@<bot> approve` /
  // `@<bot> reject [reason]` (the connector writes Jira's account mention as
  // `@<handle>`), typed and matched exactly, anywhere on the ticket, ahead of
  // screening and classification. Nothing else is ever taken as a decision.
  // A Jira comment is rich text, so formatting around the words (`*approve*`,
  // a command copied in code formatting) is markup, not part of the command:
  // matched with emphasis and code markers dropped, `_` only at a word's edge
  // (a snake_case word in a reason keeps its underscores).
  const plain = isComment ? comment.replace(/[*`~]+/g, "").replace(/(^|\s)_+|_+(?=[\s.,!?]|$)/g, "$1") : "";
  const approveMatch = isComment ? plain.match(bot.command("approve\\b")) : null;
  const rejectMatch = isComment ? plain.match(bot.command("reject\\b(.*)")) : null;
  if (approveMatch || rejectMatch) {
    return one("approval-response", {
      repo: gate.repo,
      sender: envelope.sender,
      source: envelope.source,
      triggerId,
      decision: approveMatch ? "approved" : "rejected",
      reason: rejectMatch ? rejectMatch[1]!.trim() || undefined : undefined,
    });
  }
  // The reporter answering triage (#501 phase 4): a reply in the latest
  // triage's thread while the ticket waits on `needs-info` runs triage again,
  // ahead of classification, as a reporter's comment does on GitHub. Jira puts
  // the mention in a reply, so keeping it is answering the bot; a reply that
  // removed it never got this far. Not once a build has started.
  const answersTriage = isComment && (await isTriageAnswer(deps, triggerId, jira.threadRootId, envelope.labels));
  // The ticket as the reader sees it. The run gets no Jira tools, so this is all
  // it knows of the ticket; all of it is screened along with the comment.
  const ticket = formatTicketContext({
    key: jira.key,
    url: jira.url,
    repo: gate.repo,
    title: envelope.title ?? "",
    description: jira.description,
    comments: jira.comments,
    ...(jira.issueType ? { issueType: jira.issueType } : {}),
    ...(jira.priority ? { priority: jira.priority } : {}),
    ...(jira.status ? { status: jira.status } : {}),
    labels: envelope.labels ?? [],
  });
  const full = isComment ? `${ticket}\n\nComment from ${envelope.sender}:\n${comment}` : ticket;
  const [classification, screen] = await Promise.all([
    isComment && !answersTriage ? classifyComment(comment, { issueTitle: envelope.title }) : Promise.resolve(undefined),
    screenForInjection(full),
  ]);
  const intent = answersTriage ? "triage" : classification?.intent;
  log.info("Jira ticket routed", {
    key: jira.key,
    type: envelope.type,
    intent,
    screenerFlagged: screen.flagged,
    screenerReason: screen.flagged ? screen.reason || "no reason" : undefined,
  });
  const flag = screen.flagged ? flagPrefix(screen.reason) : "";
  const base = {
    repo: gate.repo,
    sender: envelope.sender,
    source: envelope.source,
    triggerId,
    // What the run needs of the ticket beyond its text (which travels in
    // `body`/`commentBody`): which ticket it is, for the skill, and the
    // triggering comment's id, so a resumed run's re-read leaves it out, and
    // its thread, so the reply lands there. Every context key reaches the
    // skill's prompt and the run row, so the handle's description and comments
    // stay out of it.
    jira: {
      key: jira.key,
      url: jira.url,
      ...(jira.commentId ? { commentId: jira.commentId } : {}),
      ...(jira.threadRootId ? { threadRootId: jira.threadRootId } : {}),
    },
  };

  if (intent === undefined) {
    // The same view of the ticket a mention gets (its text and latest
    // comments, as `body`), with no `commentBody`: nothing was said but the
    // ticket itself, as for a newly opened GitHub issue. The screen's flag
    // goes on the ticket, there being no comment to carry it.
    const e = await evaluate(
      scope,
      candidates(defs, { kind: "event", type: "ticket.labeled" }),
      {},
      () => jiraLabeledContext(base, envelope.title, `${flag}${ticket}`),
    );
    return decide(e, noneReacts("ticket.labeled"));
  }
  const e = await evaluateIntent(scope, intent, "jira", { classified: classification }, () =>
    // The shape an issue mention hands `issue-comment` — the ticket in place of
    // the issue (no issue number), its earlier comments carried in `body`.
    jiraCommentContext(envelope, base, ticket, `${flag}${comment}`),
  );
  if (handled(e) || e.failed?.length) return decideRequest(e, "");
  return {
    action: "reply",
    message: `\`${intent}\` isn't available from Jira yet — I can answer questions about this ticket.`,
  };
}
