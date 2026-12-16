import type { EventEnvelope } from "../connectors/types.js";
import { classifyComment, classifyCommentAddsInfo, classifyIssueIntent, GITHUB_ONLY_INTENTS, WELL_KNOWN_INTENTS } from "./screen/classifier.js";
import { screenForInjection, flagPrefix } from "./screen/screen.js";
import { getManagedRepos, isManagedRepo } from "../managed-repos.js";
import { workflowByIntent } from "../workflows/catalog.js";
import {
  getRoutes,
  getBotName,
  getBotLogin,
  getHoldLabel,
  getReviewConfig,
  getAutonomyConfig,
  isAutonomousRepo,
  stageWorkflow,
  type ReviewConfig,
  type AutonomyStageConfig,
} from "../config/config.js";
import type { StateDb } from "../state/db.js";
import type { GitHubClient } from "./github/github.js";
import { isDependencyPr } from "../cron/dependabot-discovery.js";
import { holdReply } from "./pr-decisions.js";
import { logger } from "../logging/logger.js";
import { formatTicketContext } from "./jira/ticket-context.js";
import { jiraThreadRootOf } from "../notify/run-subject.js";

const log = logger("router");

/**
 * Resolve a classifier intent the router has no bespoke branch for to the
 * workflow that claims it via its `classification.intent` (issue #164). Returns
 * undefined for well-known intents (they keep their explicit, context-dependent
 * routing) and for unclaimed tokens — so this fires only for a genuinely new
 * intent an overlay workflow introduced, routing it to that workflow.
 */
function fallbackWorkflowForIntent(intent: string): string | undefined {
  if (WELL_KNOWN_INTENTS.has(intent)) return undefined;
  return workflowByIntent(intent)?.name;
}

/**
 * A routing decision — the single term for "what should process this event"
 * is `handler`. It names either an in-process handler (chat, status-report,
 * approval-response, …) or a workflow (issue-triage, pr-review, build, …);
 * the dispatcher decides which. The router itself performs no side effects.
 */
export type Route =
  | { action: "handler"; handler: string; context: Record<string, unknown> }
  /**
   * `once` makes the reply once-only on a GitHub thread: the dispatcher skips
   * it when the bot already posted the reply with that key there (#534).
   */
  | { action: "reply"; message: string; once?: string }
  | { action: "ignore"; reason: string };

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
   * Used by exactly one branch: `pr.labeled`, to learn a repo's own
   * `review.requestLabel`. The router is otherwise deliberately operator-only,
   * and that is the right default — routing is the operator's, and a router
   * that resolves repo config on every event is a fetch per event.
   *
   * This one branch is different because the label route is the ONLY way a
   * repo's `on-request` mode can actually be triggered (a GitHub App bot user
   * cannot be picked in the reviewer dropdown), and the shipped operator
   * default is `null` — so every `pr.labeled` event was dropped here before any
   * repo layer was resolved, and a key documented as repo-settable on both doc
   * surfaces did nothing (#256). The cost is one CACHED config resolution per
   * `pr.labeled` event: `fetchRepoLayer` memoises per repo for 60 s, so it is a
   * conditional request per repo per minute, far below the `resolvePrState`
   * this branch's hard ignore exists to avoid.
   *
   * Omitted (chat-only wiring, tests) means "no repo layer" — the operator's
   * value alone, which is exactly the old behaviour.
   */
  resolveRepoPolicy?: (
    workflowName: string,
    context: Record<string, unknown>,
  ) => Promise<{ review?: Partial<ReviewConfig> } | undefined>;
}

/**
 * Every label that requests a review for this PR — the operator's
 * `review.requestLabel` plus the target repo's, when it sets one.
 *
 * A SET rather than one value, because both are legitimate: an operator's label
 * is the deployment-wide affordance and a repo's is that repo's own, and
 * honouring only one of them makes the other silently inert. Like the repo
 * layer's one-way policy clamps, this is add-only — a repo can name an
 * ADDITIONAL label, never take the operator's away.
 *
 * Never throws and never blocks the route: the repo layer is best-effort
 * everywhere it is read (`resolveRepoRunConfig` degrades to the operator config
 * on a failed fetch), and a router that 500s because GitHub had a bad minute
 * would drop the event entirely.
 */
async function reviewRequestLabels(
  handler: string,
  envelope: EventEnvelope,
  deps: RouterDeps,
): Promise<ReadonlySet<string>> {
  const labels = new Set<string>();
  const operator = getReviewConfig().requestLabel;
  if (operator) labels.add(operator);
  if (!deps.resolveRepoPolicy || !envelope.repo) return labels;
  try {
    const layer = await deps.resolveRepoPolicy(handler, {
      repo: envelope.repo,
      prNumber: envelope.prNumber,
    });
    const repoLabel = layer?.review?.requestLabel;
    if (typeof repoLabel === "string" && repoLabel) labels.add(repoLabel);
  } catch (err: unknown) {
    log.warn("Could not resolve review.requestLabel; using the operator's only", {
      repo: envelope.repo,
      err,
    });
  }
  return labels;
}

/**
 * The autonomy stage a just-added label ENTERS, or undefined for every other
 * label — which is nearly every label, and is the point.
 *
 * Modelled on `reviewRequestLabels` above and held to the same discipline: it
 * never throws and never blocks the route. A router that 500s because one
 * config read had a bad minute drops the event entirely, so a failure here
 * answers "no stage" — the direction that ignores, never the one that spends.
 *
 * The one real difference, and it is deliberate: this does NOT consult the repo
 * layer. `autonomy` is OPERATOR-ONLY by design — entering a stage is a SPEND
 * decision on the operator's budget, against the operator's agent — so there is
 * no repo-settable stage label to merge in. (`review.requestLabel` is the
 * opposite case, and legitimately so: a repo naming an ADDITIONAL label is only
 * ever asking for a review of its own pull request.) That makes this a pure map
 * lookup over `getAutonomyConfig().stages` with no config fetch at all —
 * strictly cheaper than the `pr.labeled` branch it otherwise mirrors, which
 * pays one cached repo-layer resolution per event.
 */
function stageForLabel(
  addedLabel: string | undefined,
): { name: string; stage: AutonomyStageConfig } | undefined {
  if (!addedLabel) return undefined;
  try {
    for (const [name, stage] of Object.entries(getAutonomyConfig().stages)) {
      if (stage.enter === addedLabel) return { name, stage };
    }
  } catch (err: unknown) {
    log.warn("Could not resolve the autonomy stages; treating the label as no stage", {
      addedLabel,
      err,
    });
  }
  return undefined;
}

/** Friendly reply when a Slack/CLI command targets an unmanaged repo. */
function unmanagedRepoReply(repo: string): string {
  return (
    `❌ I'm not configured to work on \`${repo}\`.\n` +
    `Managed repos: ${getManagedRepos().map((r) => `\`${r}\``).join(", ")}.\n` +
    `Ask cliftonc to add it.`
  );
}

/**
 * Managed-repo gate shared by every Slack command that targets a repo.
 * Returns `{ ok: true, repo }` when the repo is present and managed, or
 * `{ ok: false, route }` carrying the reply Route to short-circuit with —
 * a missing-repo prompt or the unmanaged-repo reply. Collapses the guard
 * that was copy-pasted across triage/review/security/explore.
 */
function requireManagedRepo(
  repo: string | undefined,
  missingReply: string,
): { ok: true; repo: string } | { ok: false; route: Route } {
  if (!repo) return { ok: false, route: { action: "reply", message: missingReply } };
  if (!isManagedRepo(repo)) {
    return { ok: false, route: { action: "reply", message: unmanagedRepoReply(repo) } };
  }
  return { ok: true, repo };
}

/** Author associations that can trigger builds via @mention */
const MAINTAINER_ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Escape a string for safe interpolation into a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Bot-mention matchers derived from the configured bot handle (`getBotName()`,
 * e.g. `last-light` / `nearform-lastlight`). Only the configured handle
 * matches — there is no legacy `@last-light` fallback (the default handle is
 * already `last-light`, so existing deployments are unaffected).
 * `command` builds `@<handle> <cmd>...` matchers for the structured commands.
 */
function botMatchers(handle: string) {
  const h = escapeRegExp(handle);
  return {
    /** Bare mention gate — case-insensitive. */
    mention: new RegExp(`@${h}\\b`, "i"),
    command: (pattern: string) => new RegExp(`@${h}\\s+${pattern}`, "i"),
  };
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
 * only governs the four PR-scoped workflows, so without this an
 * `issue-triage` / `issue-comment` / `build` / `explore` / `verify` / `qa-test`
 * on a held subject would run happily — including on a held pull request, since
 * `pr-comment` and friends are not PR-scoped either.
 *
 * A ROUTER-level hard ignore, deliberately, in the same shape as `pr.labeled`'s
 * and `pr_review.submitted`'s: it costs one array lookup on labels the envelope
 * already carries, where deciding it further down would cost a `resolvePrState`
 * per event on a subject we have been told not to touch.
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
function holdRoute(
  envelope: EventEnvelope,
  bot: ReturnType<typeof botMatchers>,
): Route | null {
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
    !isDependencyPr({
      authorLogin: envelope.issueAuthor ?? "",
      title: envelope.title ?? "",
      draft: false,
    })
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

/**
 * Event routing — deterministic for most events, LLM-classified for comments.
 * Maps normalized events to the handler that should process them. Returns a
 * decision only; the dispatcher performs the side effects.
 */
export async function routeEvent(
  envelope: EventEnvelope,
  deps: RouterDeps = {},
): Promise<Route> {
  const routes = getRoutes();
  const gh = routes.github;
  const slack = routes.slack;
  const bot = botMatchers(getBotName());
  // The HOLD, before every branch below — see `holdRoute`. Above even the
  // reply-gate and re-triage short-circuits inside `comment.created`: "stay off
  // this" has no carve-outs, or it is not a hold.
  const held = holdRoute(envelope, bot);
  if (held) return held;
  switch (envelope.type) {
    case "issue.opened": {
      // Pure question issues ("how does X work?", "X vs Y?") want an ANSWER,
      // not a code change — route them to the dedicated answer workflow (web
      // search + its own model) instead of triage, which would otherwise file
      // a question as an enhancement and write an agent brief. Classified with
      // the same cheap model as comments; WORK is the safe default.
      const isQuestion = await classifyIssueIntent(
        envelope.title || "",
        envelope.body || "",
      );
      log.info("New issue classified", {
        repo: envelope.repo,
        issueNumber: envelope.issueNumber,
        classification: isQuestion ? "question" : "work",
      });
      return {
        action: "handler",
        handler: isQuestion
          ? gh.issue_answer || "answer"
          : gh.issue_opened || "issue-triage",
        context: {
          repo: envelope.repo,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          labels: envelope.labels,
        },
      };
    }

    case "issue.reopened":
      return {
        action: "handler",
        handler: gh.issue_reopened || "issue-triage",
        context: {
          repo: envelope.repo,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          reopened: true,
        },
      };

    case "issue.labeled": {
      // The label-driven pipeline: a stage's `enter` label landed on an issue,
      // so that stage's workflow runs.
      //
      // There is deliberately NO hold check in this branch. `holdRoute()` runs
      // above the switch and reads `envelope.labels`, and the connector's
      // `issues` branch of `normalize()` fills that from `payload.issue.labels`
      // BEFORE it decides the action — so a held issue is already ignored by the
      // time this case is reached, `issue.labeled` included. Verified against
      // the connector rather than assumed, because the whole hold is worth
      // nothing if one route quietly opts out of it.
      //
      // GUARD 1 of the feature's four-guard loop-safety argument: a label that
      // enters no configured stage is dropped right here. That is precisely what
      // stops the harness's OWN stage writes — `agent-building`,
      // `ready-for-human`, `agent-blocked` — from re-triggering the pipeline,
      // now that bot-sent label events reach the router at all. They reach it on
      // purpose: `github-webhook.ts` normalizes `issues.labeled` even when the
      // sender is our own bot, because `issue-triage` applies `ready-for-agent`
      // AS THE BOT and that chain has to fire. The hole is paid for here — a
      // ROUTER-level hard ignore costing one map lookup, in exactly the shape
      // `pr.labeled`'s takes.
      const entered = stageForLabel(envelope.addedLabel);
      if (!entered) {
        return {
          action: "ignore",
          reason: `label ${envelope.addedLabel ?? "(none)"} enters no autonomy stage`,
        };
      }
      // The autonomy allow-list. The dispatch gate checks this too — it must,
      // since nothing forces a dispatch through the router — so this is not the
      // enforcement point, it is the CHEAP one: a repo that never opted in pays
      // the lookup above and nothing further.
      if (!envelope.repo || !isAutonomousRepo(envelope.repo)) {
        return {
          action: "ignore",
          reason: `${envelope.repo ?? "this repo"} is not on the autonomy allow-list`,
        };
      }
      log.info("Autonomy stage entered", {
        repo: envelope.repo,
        issueNumber: envelope.issueNumber,
        stage: entered.name,
        addedLabel: envelope.addedLabel,
        senderIsBot: envelope.senderIsBot,
      });
      return {
        action: "handler",
        // The stage's own workflow, else the route, else `build` — see
        // `stageWorkflow` for why the stage wins.
        handler: stageWorkflow(entered.stage),
        context: {
          _routeKey: "github.issue_labeled",
          _stage: entered.name,
          _addedLabel: envelope.addedLabel,
          // Load-bearing downstream, not diagnostics: the dispatch gate reads
          // this for the already-built asymmetry — a BOT re-label is a hard skip
          // (it is the harness's own write echoing back), while a HUMAN
          // re-label is an explicit retry. The router records WHO relabelled and
          // decides nothing about it; `routeEvent` stays pure.
          _senderIsBot: envelope.senderIsBot,
          repo: envelope.repo,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          labels: envelope.labels,
        },
      };
    }

    case "pr.opened":
    case "pr.synchronize":
    case "pr.reopened":
      // All three deserve a fresh review on the current head SHA. The
      // pr-review skill's "skip if already reviewed this SHA" guard covers
      // the no-op case (e.g. synchronize triggered by a non-code change
      // when we already reviewed the resulting SHA), so a stable handler
      // for every PR-attention event is correct.
      return {
        action: "handler",
        handler: gh[`pr_${envelope.type.split(".")[1]}`] || "pr-review",
        context: {
          _routeKey: `github.pr_${envelope.type.split(".")[1]}`,
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          labels: envelope.labels,
        },
      };

    case "pr.checks_settled": {
      // `review.trigger: after-checks`. The connector emitted this only for a
      // PR neither `pr.checks_failed` (fix) nor `pr.checks_passed` (merge)
      // claimed, so there is no precedence left to apply here — routing is
      // unconditional and the MODE is enforced once, at the dispatch gate, by
      // `resolveReviewTrigger`. Deliberately NOT config-aware: the router's job
      // is `event → { workflow, context }`, and a review that is deferred is
      // still routed to `pr-review`, it just runs later (07 §7.4).
      return {
        action: "handler",
        handler: gh.pr_checks_settled || gh.pr_review || "pr-review",
        context: {
          _routeKey: "github.pr_checks_settled",
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          labels: envelope.labels,
          headSha: envelope.headSha,
        },
      };
    }

    case "pr.labeled": {
      // `review.requestLabel` — the REAL `on-request` mechanism, since a GitHub
      // App bot user cannot be picked in the reviewer dropdown. Every other
      // label is dropped here rather than at the dispatch gate: this is the
      // router-level hard ignore `pr_review.submitted` below already models, and
      // it is what stops routine labelling costing a `resolvePrState` each time.
      //
      // The OPERATOR's label or the target REPO's, because either is a real
      // request. Reading only the operator's made the key inert for repos: the
      // shipped default is `null`, so every `pr.labeled` event was dropped right
      // here, before any repo layer was resolved — while
      // `resolveReviewTrigger` a level down happily honoured the repo's value
      // for every OTHER route (#256). One cached resolution per label event
      // buys the documented behaviour back; see `RouterDeps.resolveRepoPolicy`.
      const handler = gh.pr_labeled || gh.pr_review || "pr-review";
      const requestLabels = await reviewRequestLabels(handler, envelope, deps);
      if (!envelope.addedLabel || !requestLabels.has(envelope.addedLabel)) {
        return {
          action: "ignore",
          reason: `label ${envelope.addedLabel ?? "(none)"} does not request a review`,
        };
      }
      return {
        action: "handler",
        handler,
        context: {
          _routeKey: "github.pr_labeled",
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          labels: envelope.labels,
        },
      };
    }

    case "pr.review_requested": {
      // Opportunistic, per 07 §7.1's caveat: GitHub's reviewer picker does not
      // offer App bot users, so `on-request` must not DEPEND on this — but the
      // Re-run button on our own `last-light/review` check arrives here too, and
      // that one is the documented affordance. Either way, a request naming
      // somebody else is not ours to answer.
      const botLogin = getBotLogin();
      if (envelope.requestedReviewer !== botLogin && envelope.requestedReviewer !== getBotName()) {
        return {
          action: "ignore",
          reason: `review requested from ${envelope.requestedReviewer ?? "(unknown)"}, not us`,
        };
      }
      return {
        action: "handler",
        handler: gh.pr_review_requested || gh.pr_review || "pr-review",
        context: {
          _routeKey: "github.pr_review_requested",
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          labels: envelope.labels,
        },
      };
    }

    case "pr.checks_failed": {
      // CI went red on a PR the connector decided we should act on: a
      // Dependabot/Renovate bump, OR a PR whose head commit WE pushed (the
      // "did my fix work?" loop). So a human's red PR DOES reach this case now,
      // whenever the bot has pushed to it — which is exactly why the routing
      // below is deterministic.
      //
      // It used to go through the LLM classifier, and that could only ever land
      // on `dependabot-ci-fix`: `fallbackWorkflowForIntent` resolves a workflow
      // by its `classification.intent`, and `pr-fix.yaml` has no
      // `classification:` block at all, so it was structurally unselectable.
      // A human's red PR therefore ran a dependency-bump prompt, the
      // `dependency-trivial`/`dependency-functional` label vocabulary and a
      // `requires-human` preflight it was never designed for. The connector
      // already computed the discriminator to decide whether to emit; carrying
      // it here is cheaper, non-flaky, and makes the two check-outcome routes
      // symmetric (`pr.checks_passed` below is deterministic for the same
      // reason). See 09-state-machine.md → D5.
      const handler = envelope.isDependencyPr
        ? workflowByIntent("dependabot-ci-fix")?.name
        : gh.pr_fix || "pr-fix";
      if (!handler) {
        return {
          action: "ignore",
          reason: "no workflow claims the dependabot-ci-fix intent",
        };
      }
      log.info("Failed checks routed", {
        repo: envelope.repo,
        prNumber: envelope.prNumber,
        handler,
        isDependencyPr: envelope.isDependencyPr,
      });
      return {
        action: "handler",
        handler,
        context: {
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          author: envelope.issueAuthor,
          labels: envelope.labels,
          headSha: envelope.headSha,
        },
      };
    }

    case "pr.checks_passed": {
      // A dependency-update PR (Dependabot / Renovate) has gone green — the
      // connector already filtered to that case. Route deterministically to
      // whichever workflow claims the `dependabot-pr-merge` intent (no
      // classifier LLM call: the connector's dependency-PR pre-filter is the
      // gate). Ignore when no workflow claims it (e.g. the workflow is disabled
      // or removed in an overlay), so a green suite never triggers stray work.
      const handler = workflowByIntent("dependabot-pr-merge")?.name;
      if (!handler) {
        return {
          action: "ignore",
          reason: "no workflow claims the dependabot-pr-merge intent",
        };
      }
      log.info("Green checks routed", { repo: envelope.repo, prNumber: envelope.prNumber, handler });
      return {
        action: "handler",
        handler,
        context: {
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          author: envelope.issueAuthor,
          labels: envelope.labels,
          headSha: envelope.headSha,
        },
      };
    }

    case "comment.created": {
      // Reply-gate short-circuit: if a paused socratic explore run is
      // waiting for any free-form message on this issue, feed the comment
      // body through without requiring an @mention or maintainer check.
      // Must sit ABOVE both the mention and role checks so plain replies
      // resume the conversation naturally.
      if (deps.db && envelope.issueNumber) {
        const triggerId = `${envelope.repo}#${envelope.issueNumber}`;
        const pendingReply = await deps.db.approvals.getPendingReplyGateByTrigger(triggerId);
        if (pendingReply) {
          return {
            action: "handler",
            handler: gh.explore_reply || "explore-reply",
            context: {
              repo: envelope.repo,
              issueNumber: envelope.issueNumber,
              sender: envelope.sender,
              reply: envelope.body,
              workflowRunId: pendingReply.workflowRunId,
            },
          };
        }
      }

      // Reporter-driven re-triage (pre-build only). A plain (non-@mention)
      // comment on an ISSUE can re-open triage so new information re-classifies
      // it — but only before the issue has entered a build, and only from
      // people whose comment is meaningful triage input. Sits above the
      // mention/maintainer gates because reporters answering won't @-mention
      // and usually aren't maintainers. Bot comments are filtered at the
      // connector, so this can't self-loop.
      if (
        deps.db &&
        envelope.issueNumber &&
        !envelope.prNumber &&
        !bot.mention.test(envelope.body)
      ) {
        const triggerId = `${envelope.repo}#${envelope.issueNumber}`;
        const buildStarted = await deps.db.runs.hasRunForTrigger(triggerId, "build");
        if (!buildStarted) {
          const isAuthor =
            !!envelope.issueAuthor && envelope.sender === envelope.issueAuthor;
          const isMaintainer = MAINTAINER_ROLES.has(envelope.authorAssociation || "");
          const hasNeedsInfo = (envelope.labels || []).includes("needs-info");

          let retriage = false;
          if (hasNeedsInfo && (isAuthor || isMaintainer)) {
            // Answering a needs-info request — any OP/maintainer reply re-triages.
            retriage = true;
          } else if (isAuthor) {
            // Any other pre-build state: re-triage only when the reporter adds
            // substantive information (not "thanks"/acknowledgement).
            retriage = await classifyCommentAddsInfo(envelope.body, {
              issueTitle: envelope.title,
            });
          }

          if (retriage) {
            log.info("Re-triaging from reporter/maintainer comment", { triggerId });
            return {
              action: "handler",
              handler: gh.issue_opened || "issue-triage",
              context: {
                repo: envelope.repo,
                issueNumber: envelope.issueNumber,
                title: envelope.title,
                sender: envelope.sender,
                commentBody: envelope.body,
                mode: "retriage",
              },
            };
          }
        }
      }

      // Only act on mentions of the configured bot handle
      if (!bot.mention.test(envelope.body)) {
        return { action: "ignore", reason: "no bot mention in comment" };
      }

      // The maintainer gate (OWNER, MEMBER, COLLABORATOR) for the ENTIRE
      // @-mention path: approve/reject, retry, security-review, verify, qa-test,
      // demo and every classified route below all sit behind it, so a non-maintainer
      // mentioning the bot gets the canned reply and nothing dispatches. The
      // reply goes out via the connector — no agent invocation needed. Once per
      // person per thread (#534): a repeat mention from them is silent.
      if (!MAINTAINER_ROLES.has(envelope.authorAssociation || "")) {
        return {
          action: "reply",
          message:
            `Thanks for the mention, @${envelope.sender}! I only act on requests from this ` +
            `repository's maintainers (owners, members and collaborators), so one of them ` +
            `needs to mention me for me to pick this up.`,
          once: `maintainer-gate:${envelope.sender.toLowerCase()}`,
        };
      }

      // Check for approval commands before LLM classification
      const approveMatch = envelope.body.match(bot.command("approve\\b"));
      const rejectMatch = envelope.body.match(bot.command("reject\\b(.*)"));
      // On a PR, `@bot approve` is only a GATE command when a gate is actually
      // waiting. With none, it is a request to approve the PR itself — which
      // the classifier routes to `pr-review`, the one workflow that can post
      // an APPROVE. Answering "No pending approval found." would tell a
      // maintainer the bot cannot do the thing it does on every clean review.
      const prWithoutGate =
        !!envelope.prNumber &&
        !!approveMatch &&
        !!deps.db &&
        !!envelope.issueNumber &&
        !(await deps.db.approvals.getPendingByTrigger(`${envelope.repo}#${envelope.issueNumber}`));
      if ((approveMatch || rejectMatch) && !prWithoutGate) {
        return {
          action: "handler",
          handler: gh.approval_response || "approval-response",
          context: {
            repo: envelope.repo,
            issueNumber: envelope.issueNumber,
            sender: envelope.sender,
            decision: approveMatch ? "approved" : "rejected",
            reason: rejectMatch ? rejectMatch[1].trim() || undefined : undefined,
          },
        };
      }

      // `@<bot> retry [reason]` — the RECORDED "go again" (03-retry-intervention.md,
      // locked decision 11's first surface).
      //
      // Structured rather than classified, because a retry has to be an exact
      // instruction: the classifier would route "@bot try again" to `build` →
      // `pr-fix`, which is a dispatch with no record behind it — the thing that
      // used to clear the escalation guard, fall into the same budget gate, and
      // post a duplicate escalation comment. What re-arms the PR is
      // `_retry` below, which the dispatcher hands to `resolvePrState` so the
      // snapshot is derived WITH the intervention rather than patched after.
      //
      // PR-only: the whole mechanism is scoped to the fix family's budgets, and
      // on an issue `retry` means nothing — it falls through to classification.
      //
      // Already maintainer-gated: the `MAINTAINER_ROLES` check above governs the
      // entire `@`-mention path. Nothing extra is needed here, and per locked
      // decision 5 nothing checks WHO — `by` is recorded for display only.
      const retryMatch = envelope.prNumber
        ? envelope.body.match(bot.command("retry\\b([\\s\\S]*)"))
        : null;
      if (retryMatch) {
        // Route to the same workflow the red-PR webhook would. `isDependencyPr`
        // is the cheap author/title predicate rather than `envelope.isDependencyPr`,
        // which the connector only computes on the check-suite routes: a comment
        // envelope carries the PR's author and title and nothing else.
        const dependencyPr = isDependencyPr({
          authorLogin: envelope.issueAuthor ?? "",
          title: envelope.title ?? "",
          draft: false,
        });
        const handler = dependencyPr
          ? workflowByIntent("dependabot-ci-fix")?.name ?? gh.pr_fix ?? "pr-fix"
          : gh.pr_fix || "pr-fix";
        const note = retryMatch[1].trim();
        log.info("Retry requested", {
          repo: envelope.repo,
          prNumber: envelope.prNumber,
          by: envelope.sender,
          handler,
        });
        return {
          action: "handler",
          handler,
          context: {
            _routeKey: "github.pr_fix",
            repo: envelope.repo,
            prNumber: envelope.prNumber,
            issueNumber: envelope.issueNumber,
            title: envelope.title,
            body: envelope.body,
            sender: envelope.sender,
            commentBody: envelope.body,
            // Consumed by the dispatcher and never forwarded to a workflow —
            // `handlePrFix` builds its dispatch context field by field.
            _retry: {
              via: "comment" as const,
              by: envelope.sender,
              ...(note ? { note } : {}),
            },
          },
        };
      }

      // Structured match for security-review before LLM classification
      const securityMatch = envelope.body.match(bot.command("security-review\\b"));
      if (securityMatch) {
        return {
          action: "handler",
          handler: gh.security_review || "security-review",
          context: { repo: envelope.repo, sender: envelope.sender, source: envelope.source },
        };
      }

      // Structured matches for verify / qa-test before LLM classification.
      // Everything after the command word is the claim (verify) or the
      // target/steps (qa-test); it flows through as `commentBody`. Both work on
      // issues and PRs. Maintainer-gated above, like security-review.
      const verifyMatch = envelope.body.match(bot.command("verify\\b([\\s\\S]*)"));
      if (verifyMatch) {
        return {
          action: "handler",
          handler: gh.verify || "verify",
          context: {
            repo: envelope.repo,
            issueNumber: envelope.issueNumber,
            ...(envelope.prNumber ? { prNumber: envelope.prNumber } : {}),
            title: envelope.title,
            sender: envelope.sender,
            commentBody: verifyMatch[1].trim() || envelope.body,
          },
        };
      }
      const qaTestMatch = envelope.body.match(bot.command("qa-test\\b([\\s\\S]*)"));
      if (qaTestMatch) {
        return {
          action: "handler",
          handler: gh.qa_test || "qa-test",
          context: {
            repo: envelope.repo,
            issueNumber: envelope.issueNumber,
            ...(envelope.prNumber ? { prNumber: envelope.prNumber } : {}),
            title: envelope.title,
            sender: envelope.sender,
            commentBody: qaTestMatch[1].trim() || envelope.body,
          },
        };
      }
      // `@<bot> demo [notes]` — record a demo video of the PR/feature.
      // Anything after the command word flows through as `commentBody` (demo
      // scope/notes). Gated to the docker QA image at the workflow level; on a
      // host without it the demo phase silently skips.
      const demoMatch = envelope.body.match(bot.command("demo\\b([\\s\\S]*)"));
      if (demoMatch) {
        return {
          action: "handler",
          handler: gh.demo || "demo",
          context: {
            repo: envelope.repo,
            issueNumber: envelope.issueNumber,
            ...(envelope.prNumber ? { prNumber: envelope.prNumber } : {}),
            title: envelope.title,
            sender: envelope.sender,
            commentBody: demoMatch[1].trim() || envelope.body,
          },
        };
      }

      // For a mention comment on a dependency-update PR (Dependabot / Renovate),
      // hand the classifier the PR author + check state so it can route an
      // ambiguous "@bot can you look at this?" the way the webhooks would: red →
      // dependabot-ci-fix, green → dependabot-pr-merge. Gated on the cheap
      // author/title predicate so ordinary PR comments pay no GitHub call, and
      // best-effort — a fetch failure just falls back to normal classification.
      const depSignals = await dependencyPrSignals(envelope, deps.github);

      // Classify intent + screen for injection in parallel. Both run on the
      // same comment text and have similar latency (single haiku call); doing
      // them in parallel keeps overall router latency at max(classifier, screener)
      // rather than their sum.
      const [{ intent }, screen] = await Promise.all([
        classifyComment(envelope.body, {
          issueTitle: envelope.title,
          isPullRequest: !!envelope.prNumber,
          ...depSignals,
        }),
        screenForInjection(envelope.body),
      ]);
      log.info("Comment classified", {
        intent,
        screenerFlagged: screen.flagged,
        screenerReason: screen.flagged ? screen.reason || "no reason" : undefined,
      });

      // When the screener flags, prefix the commentBody with a one-line
      // warning. Downstream agents anchored by agent-context/security.md
      // treat flagged content skeptically. Never refuse — false positives
      // shouldn't break legitimate comments.
      const commentBody = screen.flagged
        ? `${flagPrefix(screen.reason)}${envelope.body}`
        : envelope.body;

      if (envelope.prNumber) {
        // PR comments:
        //   build    → pr-fix (full Architect→Executor→Reviewer fix loop)
        //   review   → pr-review (a real formal review with inline comments —
        //              "can you review this?" should trigger an actual review,
        //              not a one-off Q&A answer)
        //   verify   → verify (test a behavioural claim against the PR)
        //   qa-test  → qa-test (drive a flow against the PR, step pass/fail)
        //   else     → pr-comment (diff-aware Q&A; the issue-comment skill
        //              caps at 2 file reads which isn't enough to answer
        //              "does this PR consider X?" with code-cited evidence)
        // Explore isn't meaningful on PRs since the code already exists.
        const prNovelWf = fallbackWorkflowForIntent(intent);
        const { handler: prHandler, routeKey: prRouteKey } =
          intent === "build" ? { handler: gh.pr_fix || "pr-fix", routeKey: "github.pr_fix" }
          : intent === "review" ? { handler: gh.pr_review || "pr-review", routeKey: "github.pr_review" }
          : intent === "verify" ? { handler: gh.verify || "verify", routeKey: "github.verify" }
          : intent === "qa-test" ? { handler: gh.qa_test || "qa-test", routeKey: "github.qa_test" }
          : intent === "demo" ? { handler: gh.demo || "demo", routeKey: "github.demo" }
          : prNovelWf ? { handler: prNovelWf, routeKey: `intent.${intent}` }
          : { handler: gh.pr_comment || "pr-comment", routeKey: "github.pr_comment" };
        return {
          action: "handler",
          handler: prHandler,
          context: {
            _routeKey: prRouteKey,
            repo: envelope.repo,
            prNumber: envelope.prNumber,
            issueNumber: envelope.issueNumber,
            title: envelope.title,
            body: envelope.body,
            sender: envelope.sender,
            commentBody,
          },
        };
      }

      // Issue comments: build → full build cycle, explore → socratic
      // explore workflow, security scan summary issues → security-feedback,
      // otherwise → issue-comment.
      //
      // Key on `security-scan` (not just `security`) so we only divert to
      // security-feedback on the per-run SUMMARY issue. Broken-out sub-issues
      // carry `["security", severity]` (no `security-scan`) and must stay on
      // the normal build/issue-comment path — "@<bot> build this fix"
      // on a sub-issue needs the real build cycle, not security-feedback.
      //
      // ALL comment intents on a summary issue funnel to security-feedback
      // — including BUILD ("create issues for the highs" looks like build to
      // the classifier but is really a break-out request). Approve/reject
      // regex matches already returned above, so they don't reach here.
      const hasScanSummaryLabel = (envelope.labels || []).includes("security-scan");
      if (hasScanSummaryLabel) {
        return {
          action: "handler",
          handler: gh.security_feedback || "security-feedback",
          context: {
            repo: envelope.repo,
            issueNumber: envelope.issueNumber,
            title: envelope.title,
            body: envelope.body,
            sender: envelope.sender,
            commentBody,
          },
        };
      }
      const issueNovelWf = fallbackWorkflowForIntent(intent);
      const { handler: issueSkill, routeKey: issueRouteKey } =
        intent === "build" ? { handler: gh.issue_build || "build", routeKey: "github.issue_build" }
        : intent === "explore" ? { handler: gh.issue_explore || "explore", routeKey: "github.issue_explore" }
        : intent === "verify" ? { handler: gh.verify || "verify", routeKey: "github.verify" }
        : intent === "qa-test" ? { handler: gh.qa_test || "qa-test", routeKey: "github.qa_test" }
        : intent === "demo" ? { handler: gh.demo || "demo", routeKey: "github.demo" }
        : issueNovelWf ? { handler: issueNovelWf, routeKey: `intent.${intent}` }
        : { handler: gh.issue_comment || "issue-comment", routeKey: "github.issue_comment" };
      return {
        action: "handler",
        handler: issueSkill,
        context: {
          _routeKey: issueRouteKey,
          repo: envelope.repo,
          issueNumber: envelope.issueNumber,
          title: envelope.title,
          body: envelope.body,
          sender: envelope.sender,
          commentBody,
        },
      };
    }

    case "pr_review.submitted":
    case "pr_review_comment.created":
      return { action: "ignore", reason: "PR review events not yet handled" };

    case "message": {
      const text = envelope.body.trim();
      const raw = envelope.raw as Record<string, unknown> | undefined;
      const channelId = raw?.channelId as string | undefined;
      const threadId = raw?.threadId as string | undefined;
      const teamId = (raw?.team as string | undefined) || (raw?.team_id as string | undefined) || "slack";
      const slackTriggerId = channelId && threadId
        ? `slack:${teamId}:${channelId}:${threadId}`
        : undefined;

      // Reply-gate short-circuit: if a paused socratic explore run is
      // waiting on this Slack thread, feed the message body through as
      // the next reply — this must sit above all slash-command handling
      // so replies don't get mis-parsed as commands.
      if (deps.db && slackTriggerId) {
        const pendingReply = await deps.db.approvals.getPendingReplyGateByTrigger(slackTriggerId);
        if (pendingReply) {
          return {
            action: "handler",
            handler: slack.explore_reply || "explore-reply",
            context: {
              sender: envelope.sender,
              reply: text,
              workflowRunId: pendingReply.workflowRunId,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };
        }
      }

      // Classify all Slack messages via the LLM classifier — no regex
      // commands. The classifier extracts intent, repo, issue number, and
      // reject reason from natural language. Screen for injection in parallel
      // (Slack messages are user-supplied text and reach the chat skill or a
      // workflow, both of which need the flag annotation).
      const [classification, screen] = await Promise.all([
        classifyComment(text),
        screenForInjection(text),
      ]);
      const {
        intent,
        repo: classifiedRepo,
        issueNumber: classifiedIssue,
        reason: classifiedReason,
      } = classification;
      log.info("Slack message classified", {
        intent,
        repo: classifiedRepo,
        issueNumber: classifiedIssue,
        screenerFlagged: screen.flagged,
        screenerReason: screen.flagged ? screen.reason || "no reason" : undefined,
      });

      const slackText = screen.flagged ? `${flagPrefix(screen.reason)}${text}` : text;

      switch (intent) {
        case "reset":
          return {
            action: "handler",
            handler: slack.reset || "chat-reset",
            context: { sessionId: raw?.sessionId, sender: envelope.sender, source: envelope.source },
          };

        case "status":
          return {
            action: "handler",
            handler: slack.status || "status-report",
            context: { sender: envelope.sender, source: envelope.source },
          };

        // The thread is the only thing a text `approve` / `reject` names: the
        // dispatcher finds the gate of the run reporting to it.
        case "approve":
          return {
            action: "handler",
            handler: slack.approve || "approval-response",
            context: {
              sender: envelope.sender,
              decision: "approved",
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };

        case "reject":
          return {
            action: "handler",
            handler: slack.reject || "approval-response",
            context: {
              sender: envelope.sender,
              decision: "rejected",
              reason: classifiedReason,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };

        case "build": {
          // No repo + no issue context → classifier likely over-fired on
          // an imperative verb ("delete files in X", "clean up my docs").
          // Fall through to chat rather than nag the user for a repo.
          if (!classifiedRepo) {
            return {
              action: "handler",
              handler: slack.chat || "chat",
              context: {
                sessionId: raw?.sessionId,
                message: slackText,
                sender: envelope.sender,
                source: envelope.source,
              },
            };
          }
          if (!isManagedRepo(classifiedRepo)) {
            return { action: "reply", message: unmanagedRepoReply(classifiedRepo) };
          }
          return {
            action: "handler",
            handler: slack.build || "build",
            context: {
              _routeKey: "slack.build",
              repo: classifiedRepo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              commentBody: slackText,
              source: envelope.source,
              // The thread is the requester (#501 §10): the run is keyed on
              // the issue (no `slack:` trigger id), and the thread gets the
              // checklist and the approval note with its buttons
              // (`notify/transport-for.ts`).
              channelId,
              threadId,
            },
          };
        }

        case "triage": {
          const gate = requireManagedRepo(
            classifiedRepo,
            "Which issue should I triage? e.g. `triage cliftonc/repo#42`",
          );
          if (!gate.ok) return gate.route;
          // `issue-triage` triages ONE issue. Repo-wide scanning exists only as
          // the webhooks-off cron fallback, which sets `mode: scan` — nothing on
          // this path does, so a dispatch with no issue hands a single-issue
          // workflow an empty target. That is not hypothetical: it burned a
          // sandbox for 110s, improvised a `list_issues` sweep, changed nothing,
          // emitted TRIAGE_COMPLETE and recorded SUCCEEDED. The marker
          // postcondition cannot catch it — it proves the agent didn't bail, not
          // that we asked it anything.
          if (!classifiedIssue) {
            return {
              action: "reply",
              message: `Which issue in ${gate.repo}? Triage works on one issue — e.g. \`triage ${gate.repo}#42\`. To ask *about* a repo's issues, just ask me directly and I'll look them up.`,
            };
          }
          return {
            action: "handler",
            handler: slack.triage || "issue-triage",
            context: {
              repo: gate.repo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              // Forward what was actually said, as `demo`/`question` do. Without
              // it the agent never sees the request that reached it: the run
              // above rendered an empty `commentBody`, so the word "overdue"
              // appeared nowhere in its 775-line transcript.
              commentBody: slackText,
              source: envelope.source,
            },
          };
        }

        case "review": {
          const gate = requireManagedRepo(
            classifiedRepo,
            "Which repo should I review PRs for? e.g. `review cliftonc/repo`",
          );
          if (!gate.ok) return gate.route;
          return {
            action: "handler",
            handler: slack.review || "pr-review",
            context: {
              repo: gate.repo,
              prNumber: classifiedIssue,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              source: envelope.source,
            },
          };
        }

        case "security": {
          const gate = requireManagedRepo(
            classifiedRepo,
            "Which repo should I scan? e.g. `security review cliftonc/repo`",
          );
          if (!gate.ok) return gate.route;
          return {
            action: "handler",
            handler: slack.security || "security-review",
            context: { repo: gate.repo, sender: envelope.sender, source: envelope.source },
          };
        }

        case "verify": {
          const gate = requireManagedRepo(
            classifiedRepo,
            "Which repo should I verify? e.g. `verify cliftonc/repo#42 — the fork flag creates a new session`",
          );
          if (!gate.ok) return gate.route;
          return {
            action: "handler",
            handler: slack.verify || "verify",
            context: {
              repo: gate.repo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              commentBody: slackText,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };
        }

        case "qa-test": {
          const gate = requireManagedRepo(
            classifiedRepo,
            "Which repo should I QA-test? e.g. `qa-test cliftonc/repo#42 -- login, create a project`",
          );
          if (!gate.ok) return gate.route;
          return {
            action: "handler",
            handler: slack.qa_test || "qa-test",
            context: {
              repo: gate.repo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              commentBody: slackText,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };
        }

        case "demo": {
          // `demo` shipped with a `classification:` block AND a `routes.slack.demo`
          // entry but no branch here, and `demo` is in WELL_KNOWN_INTENTS — so
          // `fallbackWorkflowForIntent` returned undefined for it and every
          // demo-classified Slack message fell through to plain chat. The route
          // was configured and unreachable; this is the branch it always needed.
          const gate = requireManagedRepo(
            classifiedRepo,
            "Which repo should I demo? e.g. `demo cliftonc/repo#42 -- the dark-mode toggle`",
          );
          if (!gate.ok) return gate.route;
          return {
            action: "handler",
            handler: slack.demo || "demo",
            context: {
              repo: gate.repo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              commentBody: slackText,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };
        }

        case "question": {
          // A substantive question targeting a managed repo → run the sandboxed
          // answer workflow (web search + repo docs), delivered back to this
          // thread. A repo-less question can't seed a sandbox workspace, so it
          // falls through to in-process chat for a quick answer (mirrors build).
          //
          // Reaching here at all is deliberately NARROW: `answer.yaml`'s
          // classification block downgrades to CHAT every question chat's own
          // read-only GitHub tools can answer (issues, PR diffs, file contents,
          // code search), so what survives is the two things chat genuinely
          // cannot do — the web, and exploring a checkout. Naming a repo is not
          // enough to get here; a sandbox provision is the cost of being wrong.
          if (!classifiedRepo) {
            return {
              action: "handler",
              handler: slack.chat || "chat",
              context: {
                sessionId: raw?.sessionId,
                message: slackText,
                sender: envelope.sender,
                source: envelope.source,
              },
            };
          }
          if (!isManagedRepo(classifiedRepo)) {
            return { action: "reply", message: unmanagedRepoReply(classifiedRepo) };
          }
          return {
            action: "handler",
            handler: slack.answer || "answer",
            context: {
              repo: classifiedRepo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              commentBody: slackText,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };
        }

        case "explore": {
          const gate = requireManagedRepo(
            classifiedRepo,
            "I'd love to help explore that idea, but I need to know which repo to work against. " +
              "Could you restate your request and include the repo? For example: " +
              '"let\'s explore adding webhooks to cliftonc/lastlight"',
          );
          if (!gate.ok) return gate.route;
          return {
            action: "handler",
            handler: slack.explore || "explore",
            context: {
              repo: gate.repo,
              issueNumber: classifiedIssue,
              sender: envelope.sender,
              commentBody: slackText,
              source: envelope.source,
              triggerId: slackTriggerId,
              channelId,
              threadId,
            },
          };
        }

        default: {
          // A novel intent an overlay workflow introduced (issue #164) → route
          // to that workflow. If it named an unmanaged repo, reject on the same
          // security boundary the built-in repo-scoped intents use.
          //
          // GitHub-only intents are excluded: the dependency workflows are
          // pr_scoped and reach `handlePrFix` through `context.prNumber`, which
          // nothing on this route sets, so dispatching one here would run it
          // with no PR at all. They fall through to chat, which can point the
          // user at the PR.
          const novelWf = GITHUB_ONLY_INTENTS.has(intent)
            ? undefined
            : fallbackWorkflowForIntent(intent);
          if (novelWf) {
            if (classifiedRepo && !isManagedRepo(classifiedRepo)) {
              return { action: "reply", message: unmanagedRepoReply(classifiedRepo) };
            }
            return {
              action: "handler",
              handler: novelWf,
              context: {
                _routeKey: `intent.${intent}`,
                repo: classifiedRepo,
                issueNumber: classifiedIssue,
                sender: envelope.sender,
                commentBody: slackText,
                source: envelope.source,
                triggerId: slackTriggerId,
                channelId,
                threadId,
              },
            };
          }
          // chat — conversational reply
          return {
            action: "handler",
            handler: slack.chat || "chat",
            context: {
              sessionId: raw?.sessionId,
              message: slackText,
              sender: envelope.sender,
              source: envelope.source,
            },
          };
        }
      }
    }

    case "ticket.labeled":
    case "ticket.comment":
      return routeJiraTicket(envelope, routes.jira, deps);

    default:
      return { action: "ignore", reason: `unhandled event type: ${envelope.type}` };
  }
}

/** Comment intents that get one reply on the ticket, as `issue-comment` gives on a GitHub issue. */
const JIRA_REPLY_INTENTS = new Set(["chat", "question", "status"]);

/**
 * A Jira ticket (issue #501, phase 1c), routed like a GitHub issue: the ticket
 * is the subject, so the trigger is `jira:{site}:{KEY}` and the repo is the one
 * the connector mapped from the project/component — the classifier's repo is
 * not consulted. A comment that asks or discusses gets one reply from the
 * shared reply process (`ticket_comment` → `ticket-comment`, the `issue-comment`
 * skill with read-only GitHub access — plan §10a), as an issue mention does; any other ask gets one comment saying it isn't available
 * from Jira yet. The trigger label is the newly-opened-question case:
 * `ticket_labeled` (`answer`), unclassified.
 */
async function routeJiraTicket(
  envelope: EventEnvelope,
  jiraRoutes: Record<string, string>,
  deps: RouterDeps,
): Promise<Route> {
  const jira = envelope.jira;
  if (!jira) return { action: "ignore", reason: `${envelope.type} without a Jira ticket` };
  const gate = requireManagedRepo(envelope.repo, `${jira.key} isn't mapped to a repo.`);
  if (!gate.ok) return gate.route;

  const isComment = envelope.type === "ticket.comment";
  const comment = envelope.body.trim();
  const triggerId = `jira:${jira.site}:${jira.key}`;

  // A run waiting for an answer on this ticket (an exploration's question):
  // a comment in that run's thread is the answer, mention or not, ahead of
  // classification, as on GitHub. One elsewhere on the ticket isn't, and is
  // routed as any comment is. A run with no thread (started by the label,
  // its checklist not yet posted) takes any comment, as GitHub does.
  if (isComment && deps.db) {
    const pending = await deps.db.approvals.getPendingReplyGateByTrigger(triggerId);
    const waiting = pending ? await deps.db.runs.getRun(pending.workflowRunId) : null;
    if (pending && waiting) {
      const root = jiraThreadRootOf(waiting);
      if (!root || root === jira.threadRootId) {
        return {
          action: "handler",
          handler: jiraRoutes.explore_reply || "explore-reply",
          context: {
            repo: gate.repo,
            sender: envelope.sender,
            reply: comment,
            workflowRunId: pending.workflowRunId,
            source: envelope.source,
            triggerId,
          },
        };
      }
    }
  }
  // Only an answer may skip the mention (the connector lets such a comment
  // through only while a run waits); anything else needs one.
  if (isComment && !botMatchers(getBotName()).mention.test(comment)) {
    return { action: "ignore", reason: "comment doesn't mention the bot" };
  }
  // The ticket as the reader sees it. The run gets no Jira tools, so this is all
  // it knows of the ticket; all of it is screened along with the comment.
  const ticket = formatTicketContext({
    key: jira.key,
    url: jira.url,
    repo: gate.repo,
    title: envelope.title ?? "",
    description: jira.description,
    comments: jira.comments,
  });
  const full = isComment ? `${ticket}\n\nComment from ${envelope.sender}:\n${comment}` : ticket;
  const [intent, screen] = await Promise.all([
    isComment
      ? classifyComment(comment, { issueTitle: envelope.title }).then((c) => c.intent)
      : Promise.resolve(undefined),
    screenForInjection(full),
  ]);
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

  // One exploration per ticket at a time (#501, 2b): the reply gate's lookup
  // takes the ticket's newest waiting gate, so a second would take the first's
  // answers. Asked for while one is in progress, point at it instead.
  const exploreHandler = jiraRoutes.explore || "explore";
  const explorationInProgress = async (handler: string): Promise<Route | null> => {
    if (handler !== exploreHandler || !deps.db) return null;
    const active = await deps.db.runs.activeForTrigger([handler], triggerId);
    if (!active) return null;
    const root = jiraThreadRootOf(active);
    const where = root ? `in [its thread](${jira.url}?focusedCommentId=${root})` : "on this ticket";
    return {
      action: "reply",
      message: `An exploration is already in progress on this ticket: answer its latest question ${where}. I can start another once it's done.`,
    };
  };

  if (intent === undefined) {
    // The same view of the ticket a mention gets (its text and latest
    // comments, as `body`), with no `commentBody`: nothing was said but the
    // ticket itself, as for a newly opened GitHub issue. The screen's flag
    // goes on the ticket, there being no comment to carry it.
    const handler = jiraRoutes.ticket_labeled || "answer";
    const busy = await explorationInProgress(handler);
    if (busy) return busy;
    return {
      action: "handler",
      handler,
      context: { ...base, title: envelope.title, body: `${flag}${ticket}` },
    };
  }
  if (JIRA_REPLY_INTENTS.has(intent)) {
    // The shape an issue mention hands `issue-comment` — the ticket in place of
    // the issue (no issue number), its earlier comments carried in `body`.
    return {
      action: "handler",
      handler: jiraRoutes.ticket_comment || "ticket-comment",
      context: {
        ...base,
        _routeKey: "jira.ticket_comment",
        title: envelope.title,
        body: ticket,
        commentBody: `${flag}${comment}`,
      },
    };
  }
  if (intent === "explore") {
    // As a mention starts `explore` on a GitHub issue: the ticket in place of
    // the issue (`body`), the mention as what was asked (`commentBody`).
    const busy = await explorationInProgress(exploreHandler);
    if (busy) return busy;
    return {
      action: "handler",
      handler: exploreHandler,
      context: {
        ...base,
        _routeKey: "jira.explore",
        title: envelope.title,
        body: ticket,
        commentBody: `${flag}${comment}`,
      },
    };
  }
  return {
    action: "reply",
    message: `\`${intent}\` isn't available from Jira yet — I can answer questions about this ticket.`,
  };
}
