import { EventEmitter } from "events";
import { Hono, type Context } from "hono";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import type { Connector, EventEnvelope, EventType } from "./types.js";
import {
  isManagedRepo,
  setInstallationRepos,
  addInstallationRepos,
  removeInstallation,
  removeInstallationRepos,
  renameInstallationAccount,
  renameInstallationRepo,
} from "../managed-repos.js";
import { getInstallationDirectory } from "../engine/github/installations.js";
import { logger } from "../logging/logger.js";
import {
  ByteBudget,
  GITHUB_WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_BODY_READ_DEADLINE_MS,
  readWebhookBody,
  webhookUnverifiedBodyBudgetBytes,
  ReplayCache,
  webhookMaxBodyBytes,
} from "./webhook-ingress.js";

const log = logger("github");

/**
 * How long a delivery is remembered, and how many keys are kept at most (each
 * delivery records two: its id and the hash of its body).
 */
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const DELIVERY_CACHE_MAX = 20_000;

export interface GitHubWebhookConfig {
  /**
   * Port the harness HTTP server listens on. Retained for compatibility with
   * existing callers/tests; the connector no longer opens the listener itself
   * — `main()` owns the shared Hono app + `serve()` lifecycle now.
   */
  port: number;
  webhookSecret: string;
  /** Bot login name to ignore self-events */
  botLogin: string;
  /**
   * Shared Hono app to register `/webhooks/github` onto. When omitted, the
   * connector creates its own app (used by unit tests that drive it via
   * `honoApp.request(...)` standalone).
   */
  app?: Hono;
  /**
   * Largest request body accepted, in bytes; a larger one is answered 413
   * before it is buffered or hashed. Default: `WEBHOOK_MAX_BODY_BYTES`, else
   * GitHub's documented 25 MB payload cap.
   */
  maxBodyBytes?: number;
  /**
   * Most bytes of unauthenticated bodies buffered at once, across every
   * delivery whose signature is not yet checked; a delivery whose next chunk
   * (or declared length) would pass it is answered 503. Default:
   * `WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES`, else 64 MiB.
   */
  unverifiedBodyBudgetBytes?: number;
  /** Longest a body may take to arrive before it is answered 408 (default 15 s). */
  bodyReadDeadlineMs?: number;
  /** Test seam: the clock the delivery-id replay cache reads. */
  now?: () => number;
  /** GitHub App MCP client for posting replies */
  replyFn?: (owner: string, repo: string, issueNumber: number, body: string) => Promise<void>;
  /**
   * Settle-aware aggregate check conclusion for a ref (delegates to
   * `GitHubClient.getChecksConclusion`). Lets the connector emit a
   * dependency-PR `pr.checks_passed` / `pr.checks_failed` event only when the
   * head SHA's checks have FULLY settled — so a repo with several
   * check-reporting apps fires ONE event per SHA (the last suite to settle),
   * not one per suite. When unset (standalone unit tests), the connector keeps
   * its legacy per-suite behaviour.
   */
  getChecksConclusion?: (
    owner: string,
    repo: string,
    ref: string,
  ) => Promise<"passing" | "failing" | "pending" | "none">;
  /**
   * The open PR(s) whose HEAD is this commit (delegates to
   * `GitHubClient.listOpenPrNumbersForHeadSha`) — the FORK-PR fallback for
   * `check_suite` / `check_run` payloads, whose own `pull_requests[]` is empty
   * unless the PR's head branch lives on the base repo.
   *
   * Without it every check-driven route is same-repo-only, which under
   * `review.trigger: after-checks` means a fork PR defers on `pr.opened`,
   * posts the `queued` placeholder, and never gets the settle event that would
   * conclude it. When unset (standalone unit tests) the connector keeps the
   * payload-only behaviour.
   */
  listOpenPrNumbersForHeadSha?: (
    owner: string,
    repo: string,
    sha: string,
  ) => Promise<number[]>;
  /**
   * The OPERATOR's `review.trigger`, read live.
   *
   * `check_suite.completed` is broadened past dependency PRs — to
   * `pr.checks_settled` — only under `after-checks`, because that is the only
   * mode with a consumer. Emitting is what costs event volume, and a repo that
   * opts itself into `after-checks` under an `eager` operator is covered by the
   * 30-minute `check-prs-awaiting-review` sweep. Unset (standalone unit tests)
   * reads as "not after-checks".
   */
  reviewTrigger?: () => "eager" | "after-checks" | "on-request";
  /**
   * Called when the App is uninstalled from an account, with that installation
   * id. Lets the harness drop any client memoized against it, so a later
   * re-install (which mints a NEW installation id) can't reuse a dead one.
   */
  onInstallationRemoved?: (installationId: string) => void;
  /**
   * Invalidate the dashboard team-visibility cache (issue #169). Called on
   * `team` / `membership` / `organization` events with the affected scope.
   *
   * **Invalidation, not re-derivation.** The cache is filled on demand, per
   * logged-in user, so the right response to "this team changed" is to forget
   * what we knew and let the next dashboard request pay for a fresh answer —
   * not to crawl the team here, which in a big org would put an unbounded walk
   * on the webhook hot path. Absent when the feature is off / no DB (tests).
   */
  onTeamChanged?: (scope: { org: string; teamSlug?: string; login?: string }) => void;
  /**
   * A delivery changed what the BOARD would render, with its `owner/repo`.
   *
   * **Invalidation, not re-derivation**, for the same reason {@link
   * onTeamChanged} gives: the handler is a cache delete, so a delivery for a
   * repo nobody is looking at costs a Map miss.
   *
   * Two things make it unlike every other hook here. It is called ABOVE the
   * `IGNORED_ACTIONS` filter, because the single most important board signal is
   * one that filter drops — `closed`, which is how a merged PR or a closed
   * issue LEAVES the board's universe (the GitHub read lists OPEN items only).
   * And it does NOT consume the delivery: there is no `return` after it, so the
   * event still normalizes and dispatches exactly as before. It is a
   * side-effect, not a handler.
   */
  onBoardChanged?: (repo: string) => void;
  /**
   * Every signed delivery's `sender` (login + numeric id), before any
   * filtering: GitHub vouches that the login belongs to that id now, so a
   * stale `users` row of another id holding the login can be detached
   * (`UserStore.detachLogin`). A side effect; failures never cost the delivery.
   */
  onSender?: (login: string, githubId: number) => void;
  /**
   * A formal review the bot's own account submitted (`pull_request_review`
   * `submitted`, reviewer = `botLogin`), from any repo the App is installed
   * on. The harness-wide review guard (`handlers/own-review-check.ts`)
   * dismisses one the harness did not post. Synchronous by contract: the
   * hook starts its work and returns.
   */
  onOwnReview?: (review: { owner: string; repo: string; prNumber: number; reviewId: number; state: string; commitId: string | null }) => void;
  /**
   * A pull request in a managed repo was opened or closed (#501 plan §8: a
   * Jira ticket follows the PR its build opened). Called ahead of the
   * ignored-actions and bot filters, since `closed` never reaches them and
   * every PR Last Light opens is bot-authored; fire and forget, the delivery
   * goes on exactly as before.
   */
  onPullRequestLifecycle?: (event: { action: string } & Record<string, unknown>) => Promise<void> | void;
}

/**
 * Deliveries after which a cached board answer is wrong.
 *
 * Kept to the label and lifecycle actions: the board renders OPEN issues filed
 * under stage labels, each linking the pull requests that close it, so these
 * are exactly the deliveries that move a card, add one, take one away, or
 * change a card's PR link (a PR opening, closing or leaving draft).
 *
 * Deliberately NOT conditioned on the label's NAME. This connector has no
 * config access by design (the same argument the managed-repo filter makes),
 * so it cannot know which labels are configured stages — and a cache delete is
 * cheap enough that it does not need to. `unlabeled` and `deleted` come along
 * for free here; both are in `IGNORED_ACTIONS`, both change the board, and
 * nothing below this line would ever hear about either.
 */
const BOARD_RELEVANT: Record<string, Set<string>> = {
  issues: new Set(["opened", "reopened", "closed", "labeled", "unlabeled", "transferred", "deleted"]),
  pull_request: new Set(["opened", "reopened", "closed", "ready_for_review", "labeled", "unlabeled"]),
};

function isBoardRelevant(eventType: string | undefined, action: string | undefined): boolean {
  if (!eventType || !action) return false;
  return BOARD_RELEVANT[eventType]?.has(action) === true;
}

/** The check-run name whose "Re-run" button is a review request. */
const REVIEW_CHECK_NAME = "last-light/review";

/**
 * GitHub webhook actions we skip — these are noisy and never need agent work.
 *
 * NOTE: `synchronize` is intentionally NOT in this set. It fires on every new
 * commit pushed to a PR's branch and is the canonical "needs a fresh review"
 * trigger — without it, branch protection requiring `last-light/review`
 * would block merges after a REQUEST_CHANGES + fix-commit cycle (the new
 * SHA would never get a check posted against it). The handler maps it to
 * `pr.synchronize` and routes to pr-review.
 *
 * `labeled` left this set in Phase 7: `review.requestLabel` is the real
 * `on-request` mechanism (GitHub App bot users are not selectable in the
 * reviewer picker, so `review_requested` cannot be), and the router drops every
 * PR label that is not the configured one — so the widening costs a normalize
 * call, not a dispatch.
 *
 * An ISSUE label no longer falls out either. The software-factory pipeline
 * makes a stage label the source of truth for where an issue is, so
 * `issues.labeled` normalizes to `issue.labeled` and the router drops every
 * label that is not a configured `autonomy.stages` entry — the same shape as
 * the PR case above, and the same cost model: a normalize call, not a dispatch.
 *
 * `unlabeled` STAYS in this set, deliberately. Removing a stage label is
 * ambiguous ("not ready" vs "I'll take it myself" vs a mis-click) and is the
 * gesture a human makes to STOP things; taking it out of this set would turn
 * every stage retraction into a dispatch. The hold label is the stop
 * mechanism, and it already outranks every route.
 */
const IGNORED_ACTIONS = new Set([
  "deleted",
  "edited",
  "unlabeled",
  "assigned",
  "unassigned",
  "closed",
  "milestoned",
  "demilestoned",
  "locked",
  "unlocked",
  "transferred",
  "pinned",
  "unpinned",
]);

export class GitHubWebhookConnector extends EventEmitter implements Connector {
  readonly name = "github";
  private app: Hono;
  private config: GitHubWebhookConfig;
  /**
   * Deliveries handled in the last 24 h, keyed by `X-GitHub-Delivery` id AND by
   * the sha256 of the signed body (in memory; a restart clears it).
   */
  private deliveries: ReplayCache;

  constructor(config: GitHubWebhookConfig) {
    super();
    this.config = config;
    this.deliveries = new ReplayCache(DELIVERY_TTL_MS, DELIVERY_CACHE_MAX, config.now);
    // Register onto the shared app when given one; otherwise self-create (tests).
    this.app = config.app ?? new Hono();
    this.setupRoutes();
  }

  /**
   * Expose the Hono app so the main server can mount additional routes
   * (e.g., /api/run for the CLI trigger).
   */
  get honoApp() {
    return this.app;
  }

  private setupRoutes() {
    // GitHub webhook endpoint. (`/health` is owned by main()'s shared app so it
    // exists in chat-only mode too — see src/server.ts.)
    const maxBody = this.config.maxBodyBytes ?? webhookMaxBodyBytes(GITHUB_WEBHOOK_MAX_BODY_BYTES);
    // Until its signature is checked a body is anyone's: the bytes buffered
    // across all such bodies are bounded, charged as they arrive (a slow
    // client holds only what it has sent), and each body must arrive within a
    // deadline, so a flood of large or slow bodies cannot hold the process's
    // memory or crowd out GitHub's own deliveries.
    const unverified = new ByteBudget(this.config.unverifiedBodyBudgetBytes ?? webhookUnverifiedBodyBudgetBytes());
    const deadlineMs = this.config.bodyReadDeadlineMs ?? WEBHOOK_BODY_READ_DEADLINE_MS;
    const readErrors = { 400: "request body not received", 408: "request body timed out", 413: "request body too large" } as const;
    this.app.post("/webhooks/github", async (c) => {
      const lease = unverified.lease();
      let body: string;
      try {
        const read = await readWebhookBody(c.req.raw, { maxBytes: maxBody, deadlineMs, lease });
        if (!read.ok) {
          if (read.status === 503) {
            log.warn("Refused a GitHub delivery: too many unverified body bytes in flight");
            return c.json({ error: "busy" }, 503, { "Retry-After": "5" });
          }
          return c.json({ error: readErrors[read.status] }, read.status);
        }
        body = read.body;
        // Verify webhook signature
        const signature = c.req.header("x-hub-signature-256");
        if (!signature || !this.verifySignature(body, signature)) {
          return c.json({ error: "Invalid signature" }, 401);
        }
      } finally {
        lease.release();
      }

      const eventType = c.req.header("x-github-event");
      const headerDeliveryId = c.req.header("x-github-delivery");
      const deliveryId = headerDeliveryId || crypto.randomUUID();

      // A delivery handled in the last 24 h is a replay or a redelivery of
      // work already done: acknowledge it and do nothing. Two keys: the
      // delivery id, and the hash of the body — the id is not covered by the
      // signature, so a copy of the signed bytes under a fresh id is the same
      // delivery. A delivery that wasn't handled (a non-2xx answer, or a
      // throw) is forgotten under both keys, so redelivering it from GitHub
      // still works.
      const replayKeys = [`body:${createHash("sha256").update(body).digest("hex")}`];
      if (headerDeliveryId) replayKeys.push(`id:${headerDeliveryId}`);
      if (this.deliveries.checkAndMarkAny(replayKeys)) {
        log.info("Dropped a repeated GitHub delivery", { deliveryId, eventType });
        return c.json({ duplicate: true, id: deliveryId }, 200);
      }
      const forget = () => {
        for (const key of replayKeys) this.deliveries.forget(key);
      };
      try {
        const res = await this.handleVerifiedDelivery(c, body, eventType, deliveryId);
        if (res.status >= 300) forget();
        return res;
      } catch (err) {
        forget();
        throw err;
      }
    });
  }

  /** Everything after the signature and replay checks. */
  private async handleVerifiedDelivery(
    c: Context,
    body: string,
    eventType: string | undefined,
    deliveryId: string,
  ): Promise<Response> {
    {
      let payload: any;
      try {
        payload = JSON.parse(body);
      } catch {
        return c.json({ error: "Invalid JSON" }, 400);
      }

      const action = payload.action;

      // A delivery that names its installation's account (`installation.account`,
      // on the installation events) is the cheapest and freshest
      // owner→installation mapping there is, and the App may be installed on
      // several accounts — so record it before anything else, including on
      // deliveries we go on to filter out. Only that field: a repository's
      // owner is not the installation's account (a repo transferred out of an
      // installed account still delivers under the old installation), and
      // keying the installation by it would mint tokens for one account on
      // another's installation. Every other owner resolves through the App's
      // installation list. Signature is already verified.
      getInstallationDirectory()?.note(
        payload.installation?.account?.login,
        payload.installation?.id,
        payload.installation?.account?.type,
      );

      const senderLogin = payload.sender?.login;
      const senderId = payload.sender?.id;
      if (typeof senderLogin === "string" && senderLogin && Number.isSafeInteger(senderId)) {
        try {
          this.config.onSender?.(senderLogin, senderId);
        } catch (err: unknown) {
          log.debug("Sender hook failed", { err });
        }
      }

      // Keep the discovered installation-repo list live. These events carry no
      // `payload.repository` (they're app-wide) and `installation`/`deleted`
      // would otherwise be dropped by IGNORED_ACTIONS below — so handle them
      // first, before any action/repo filtering.
      if (eventType === "installation" || eventType === "installation_repositories") {
        this.handleInstallationEvent(eventType, action, payload);
        return c.json({ accepted: true, kind: "installation-sync" }, 200);
      }

      // Renames move names the grant, the managed list and the owner →
      // installation directory are keyed on; the old name is free for anyone
      // to register. Nothing routes these to a workflow.
      if (eventType === "installation_target" || (eventType === "repository" && (action === "renamed" || action === "deleted"))) {
        this.handleRenameEvent(eventType, action, payload);
        return c.json({ accepted: true, kind: "installation-sync" }, 200);
      }

      // Team/org membership changes invalidate the dashboard visibility cache
      // (issue #169). Handled here for the same reason as the block above:
      // these are org-wide events with no `payload.repository`, and several of
      // their actions (`deleted`, `edited`) are in IGNORED_ACTIONS below.
      if (eventType === "team" || eventType === "membership" || eventType === "organization") {
        this.handleTeamEvent(eventType, action, payload);
        return c.json({ accepted: true, kind: "team-visibility-sync" }, 200);
      }

      // The repo this delivery is about. Read HERE rather than at the
      // managed-repo filter below, because the board hook above that filter
      // needs it — `closed` never reaches the filter at all.
      const repoFullName = payload.repository?.full_name;

      // The BOARD's cached GitHub answer, dropped on the deliveries that change
      // it. NOTE AND CONTINUE: no `return` — the delivery goes on to normalize
      // and dispatch exactly as before. See `onBoardChanged` for why it sits
      // above the filter rather than below it.
      // By id too, as below: a same-name repo that isn't the approved one clears nothing.
      if (repoFullName && isManagedRepo(repoFullName, payload.repository?.id) && isBoardRelevant(eventType, action)) {
        try {
          this.config.onBoardChanged?.(repoFullName);
        } catch (err: unknown) {
          // A cache that refuses to clear must not cost us the delivery.
          log.debug("Board invalidation hook failed", { repoFullName, err });
        }
      }

      // The PR a Jira ticket follows. NOTE AND CONTINUE, as the board hook
      // above: no `return`, and a hook that fails must not cost the delivery.
      if (
        eventType === "pull_request" &&
        (action === "opened" || action === "closed") &&
        repoFullName &&
        // With the delivery's repository id, as dispatch checks it below: a
        // same-name repository that isn't the one approved is not managed.
        isManagedRepo(repoFullName, payload.repository?.id) &&
        this.config.onPullRequestLifecycle
      ) {
        Promise.resolve()
          .then(() => this.config.onPullRequestLifecycle!({ ...payload, action }))
          .catch((err: unknown) => log.warn("Pull-request lifecycle hook failed", { repoFullName, err }));
      }

      // A formal review by the bot's own account: checked against the
      // harness's record of the reviews it posts, before the bot-sender
      // filter drops the delivery. Nothing routes it to a workflow.
      if (eventType === "pull_request_review" && action === "submitted") {
        const own = ownReviewOf(payload, this.config.botLogin);
        if (own) {
          try {
            this.config.onOwnReview?.(own);
          } catch (err: unknown) {
            log.error("The own-review check failed to start", { repo: repoFullName, err });
          }
          return c.json({ accepted: true, kind: "own-review-check" }, 200);
        }
      }

      // Filter out ignored actions
      if (action && IGNORED_ACTIONS.has(action)) {
        return c.json({ filtered: true, reason: `action=${action}` }, 200);
      }

      // Filter out bot events (self-loop prevention).
      //
      // Exception: `pull_request` opened/synchronize/reopened from a bot
      // sender must still flow through. A bot opening its own PR or
      // pushing a fix commit is the canonical "needs a fresh review"
      // signal — without this exception, a REQUEST_CHANGES verdict on a
      // bot-authored PR followed by a fix commit would be invisible to
      // the harness, leaving branch protection (which requires a check
      // on the latest SHA) permanently blocked.
      //
      // Loop risk on this exception is low: pr-review posts a PR Review
      // (`pr_review.submitted`, currently unrouted) and a Check Run
      // (`check_run.completed`, no event type at all here) — nothing the
      // agent acts on. Comment/issue paths still keep the strict filter
      // to avoid the bot replying to its own comments.
      const isBotSender = isBotSenderOf(payload, this.config.botLogin);
      const isPrAttention =
        eventType === "pull_request" &&
        (action === "opened" ||
          action === "synchronize" ||
          action === "reopened" ||
          // A draft becoming ready is exactly when a deferred review should
          // fire, so it carries the same exemption as `opened` — which it maps
          // to (07 §7.3). Pairs with `review.skipDraft`.
          action === "ready_for_review");
      // The two new review-request signals. They do NOT get the bot-sender
      // exemption above (a human applies a label or asks for a review), but they
      // DO get the bot-authored-PR filter below — we can never review our own PR.
      const isPrReviewSignal =
        eventType === "pull_request" && (action === "labeled" || action === "review_requested");
      // A `check_suite.completed` (CI went red) is always sent by a bot — the
      // CI app / github-actions[bot] — so it would be dropped by the bot-sender
      // filter below without this exception. It carries nothing the agent
      // replies to (it drives the pr.checks_failed → fix path), so there's no
      // self-reply loop risk. See normalize()'s check_suite case.
      const isCheckAttention = eventType === "check_suite" && action === "completed";
      // A stage label applied to an ISSUE. `issue-triage` applies
      // `ready-for-agent` AS OUR OWN BOT, so without this exemption the
      // triage → build chain never fires from a webhook at all — the pipeline
      // stops being autonomous, which is the one thing it exists to be.
      //
      // Deliberately NOT conditioned on the label's NAME. The connector has no
      // config access — it cannot know which labels are configured pipeline
      // stages — and the router already owns exactly that lookup for
      // `pr.labeled`, so a second copy here would be free to disagree with the
      // first. IGNORED_ACTIONS says it of the same widening on the PR side, and
      // it holds identically here: the widening costs a normalize call, not a
      // dispatch.
      //
      // The price is real and worth naming: our own stage-advance writes
      // (`agent-building`, `ready-for-human`, `agent-blocked`) each now produce
      // an ADMITTED delivery, which the router then drops on a map lookup.
      //
      // This removes the bot-sender loop guard for this one action, so what
      // replaces it has to be said out loud. Four independent guards stand
      // behind it, and a loop needs ALL of them to fail:
      //   1. the router routes only the configured stage `enter:` labels —
      //      every other label dies at the map lookup;
      //   2. the dispatch-time stage advance REMOVES the entry label before the
      //      run starts, so the label that admitted the delivery is gone by the
      //      time the run could re-apply it;
      //   3. `hasRunForTrigger(triggerId, "build")` is a DB FACT that survives
      //      a failed label write — it is the guard that still holds when (2)
      //      does not, and it must never be weakened;
      //   4. budget ceilings bound the blast radius if (1)–(3) somehow all fail.
      //
      // And the hole is NARROW. Bot-sent `issues.opened` and `comment.created`
      // still drop on the filter below, so the bot still cannot reply to
      // itself — the failure mode the strict filter was written for.
      const isStageAttention = eventType === "issues" && action === "labeled";
      if (isBotSender && !isPrAttention && !isCheckAttention && !isStageAttention) {
        return c.json({ filtered: true, reason: "bot sender" }, 200);
      }

      // Never review a PR the bot itself authored. The pr-attention exception
      // above deliberately lets bot *senders* through (a bot fix-commit on a
      // human's PR is a legitimate re-review signal), but a PR whose **author**
      // is the bot is a different thing: the App can't submit a formal review
      // of its own PR (GitHub 422 "Can not approve your own pull request") and
      // a self-review has no gating value. Filter on the author, not the
      // sender, so a bot `synchronize` on a human-authored PR still flows
      // through while the bot's own PRs are dropped before any sandbox spawns.
      const prAuthor = payload.pull_request?.user?.login || "";
      const isBotAuthoredPr =
        (isPrAttention || isPrReviewSignal) &&
        (prAuthor === this.config.botLogin || prAuthor.endsWith("[bot]"));
      if (isBotAuthoredPr) {
        return c.json(
          { filtered: true, reason: "bot-authored PR (self-review)" },
          200,
        );
      }

      // Filter out repos not in the managed allowlist. The GitHub App may be
      // installed on additional repos but we only operate on those we explicitly
      // manage. See src/managed-repos.ts.
      if (!isManagedRepo(repoFullName, payload.repository?.id)) {
        log.info("Filtered webhook for unmanaged repo", { repoFullName });
        return c.json({ filtered: true, reason: `repo not managed: ${repoFullName}` }, 200);
      }

      // Normalize to EventEnvelope
      const envelope = await this.normalize(eventType!, action, payload, deliveryId);
      if (!envelope) {
        return c.json({ filtered: true, reason: "unmapped event" }, 200);
      }

      // Emit asynchronously — don't block the webhook response
      setImmediate(() => this.emit("event", envelope));

      return c.json({ accepted: true, id: deliveryId }, 202);
    }
  }

  /**
   * Apply an `installation` / `installation_repositories` event to the in-memory
   * managed-repo list (src/managed-repos.ts). We apply the payload diff directly
   * — the events carry the affected repos' `full_name`, so no API round-trip is
   * needed. The list is seeded at boot; these keep it current between restarts.
   *
   * **Scoped to `payload.installation.id`.** These events are per-account: a
   * `created` lists only the new account's repos and a `deleted` means only that
   * account went away. Applying either to a single global set — as this used to
   * — made installing the App on a second org reset the managed list to just
   * that org, and uninstalling from it clear the list entirely.
   */
  private handleInstallationEvent(
    eventType: string,
    action: string | undefined,
    payload: any,
  ): void {
    const names = (repos: any): Array<{ name: string; id?: number }> =>
      Array.isArray(repos)
        ? repos
            .filter((r: any) => typeof r?.full_name === "string" && r.full_name)
            .map((r: any) => (typeof r.id === "number" ? { name: r.full_name, id: r.id } : { name: r.full_name }))
        : [];
    const installationId = payload.installation?.id;
    const account = payload.installation?.account?.login;
    if (installationId === undefined || installationId === null) {
      log.warn("Installation event without an installation id — ignored", { eventType, action });
      return;
    }
    const id = String(installationId);

    if (eventType === "installation_repositories") {
      if (action === "added") {
        const added = names(payload.repositories_added);
        addInstallationRepos(id, added);
        log.info("Installation repos added", { installationId: id, account, repos: added.map((r) => r.name) });
      } else if (action === "removed") {
        const removed = names(payload.repositories_removed);
        removeInstallationRepos(id, removed);
        log.info("Installation repos removed", { installationId: id, account, repos: removed.map((r) => r.name) });
      }
      return;
    }

    // eventType === "installation"
    if (action === "created" || action === "unsuspend") {
      // Both payloads list the granted repos; set exactly them for THIS
      // installation, leaving every other account's set alone. `unsuspend` is
      // grouped with `created` because a suspension takes the account out of
      // service entirely (below) — coming back is the same restoration.
      const repos = names(payload.repositories);
      setInstallationRepos(id, repos);
      getInstallationDirectory()?.setSuspended(id, false);
      log.info(action === "created" ? "App installed" : "App unsuspended", {
        installationId: id,
        account,
        repoCount: repos.length,
      });
    } else if (action === "deleted" || action === "suspend") {
      // A SUSPENDED installation still exists and keeps its id, but every token
      // mint against it 403s — so as far as the harness is concerned it is out
      // of service exactly like an uninstall, and its repos must stop being
      // managed. The difference is only in the directory: `suspend` keeps the
      // account visible (flagged) for the admin surface, `deleted` forgets it.
      removeInstallation(id);
      if (action === "suspend") getInstallationDirectory()?.setSuspended(id, true);
      else getInstallationDirectory()?.forget(id);
      this.config.onInstallationRemoved?.(id);
      log.info(action === "deleted" ? "App uninstalled" : "App suspended", {
        installationId: id,
        account,
      });
    }
  }

  /**
   * Apply an account rename (`installation_target` → `renamed`) or a repo
   * rename / deletion (`repository` → `renamed` / `deleted`) to the
   * installation directory and the installation's repo set, so the old name
   * resolves to nothing. Approved names are not rewritten: a renamed repo is
   * approved again under its new name, and its pinned repository id keeps a
   * newcomer under the old name from inheriting the approval.
   */
  private handleRenameEvent(eventType: string, action: string | undefined, payload: any): void {
    const installationId = payload.installation?.id;
    if (installationId === undefined || installationId === null) {
      log.warn("Rename event without an installation id — ignored", { eventType, action });
      return;
    }
    const id = String(installationId);
    if (eventType === "installation_target") {
      if (action !== "renamed") return;
      const to = typeof payload.account?.login === "string" ? payload.account.login : "";
      const from = typeof payload.changes?.login?.from === "string" ? payload.changes.login.from : "";
      if (!to) return;
      getInstallationDirectory()?.renameAccount(id, to);
      if (from) renameInstallationAccount(id, from, to);
      log.warn("App installation account renamed; approved repo names under the old login no longer match", { installationId: id, from, to });
      return;
    }
    const repo = payload.repository;
    const fullName = typeof repo?.full_name === "string" ? repo.full_name : "";
    if (!fullName) return;
    const repoId = typeof repo?.id === "number" ? repo.id : undefined;
    if (action === "deleted") {
      removeInstallationRepos(id, [fullName]);
      log.info("Installation repo deleted", { installationId: id, repo: fullName });
      return;
    }
    const fromName = payload.changes?.repository?.name?.from;
    const owner = repo?.owner?.login ?? fullName.split("/")[0];
    if (typeof fromName !== "string" || !fromName || !owner) return;
    const from = `${owner}/${fromName}`;
    renameInstallationRepo(id, from, { name: fullName, id: repoId });
    log.warn("Installation repo renamed; an approval under the old name no longer matches", { installationId: id, from, to: fullName });
  }

  /**
   * Keep the dashboard team-visibility cache honest (issue #169) by FORGETTING
   * what a change invalidated — never by re-deriving it here.
   *
   * The cache is per-logged-in-user and filled on demand, so the cheapest
   * correct response to any of these events is a delete: the next dashboard
   * request re-resolves, and only for people who actually use it. Re-deriving
   * on the webhook would put an unbounded org walk on the delivery path, which
   * is exactly the failure mode this design exists to avoid.
   *
   * Scoping, by event:
   * - `membership` — names the person AND the team. Drop that person's answer.
   * - `team` — names the team only (created/deleted/edited, and the
   *   `*_to_repository` pair that changes the grant). Drop the team, which
   *   drops every member's answer with it.
   * - `organization` — `member_removed` / `member_added` name the person;
   *   they may have left the org entirely, so drop their answer too.
   */
  private handleTeamEvent(eventType: string, action: string | undefined, payload: any): void {
    const onTeamChanged = this.config.onTeamChanged;
    if (!onTeamChanged) return;
    const org: string | undefined = payload.organization?.login;
    if (!org) {
      log.debug("Team-scope event without an organization — ignored", { eventType, action });
      return;
    }

    if (eventType === "membership") {
      const login: string | undefined = payload.member?.login;
      const teamSlug: string | undefined = payload.team?.slug;
      if (!login) return;
      onTeamChanged({ org, teamSlug, login });
      log.info("Team membership changed — visibility cache invalidated", {
        org,
        team: teamSlug,
        login,
        action,
      });
      return;
    }

    if (eventType === "organization") {
      // Only the membership actions matter. `renamed` / `deleted` would need a
      // wider sweep, but they also make every subsequent resolve fail open on
      // its own, so there is nothing to protect against.
      if (action !== "member_added" && action !== "member_removed") return;
      const login: string | undefined = payload.membership?.user?.login;
      if (!login) return;
      onTeamChanged({ org, login });
      log.info("Org membership changed — visibility cache invalidated", { org, login, action });
      return;
    }

    // eventType === "team"
    const teamSlug: string | undefined = payload.team?.slug;
    if (!teamSlug) return;
    onTeamChanged({ org, teamSlug });
    log.info("Team changed — visibility cache invalidated", { org, team: teamSlug, action });
  }

  /**
   * Settle-aware aggregate check conclusion for a ref, via the injected
   * `getChecksConclusion` client. Returns `fallback` when no client is wired
   * (standalone unit tests) or the SHA is missing, preserving the legacy
   * per-suite emit so those paths behave as before. Never throws — a lookup
   * error resolves to the fallback so a transient GitHub hiccup doesn't drop a
   * genuine event.
   */
  private async settledConclusion(
    repoFullName: string | undefined,
    sha: string | undefined,
    fallback: "passing" | "failing",
  ): Promise<"passing" | "failing" | "pending" | "none"> {
    if (!this.config.getChecksConclusion || !repoFullName || !sha) return fallback;
    const [owner, repo] = repoFullName.split("/");
    try {
      return await this.config.getChecksConclusion(owner, repo, sha);
    } catch (err) {
      log.warn("getChecksConclusion failed", { repoFullName, sha: sha.slice(0, 7), err });
      return fallback;
    }
  }

  /**
   * The PR a `check_suite` / `check_run` delivery is about.
   *
   * The payload's own `pull_requests[]` is authoritative and free — but GitHub
   * fills it only when the head branch lives on the base repo. A FORK PR gets
   * an empty array, and every check-driven route keyed on it (the settle emit,
   * the Re-run buttons) then drops the delivery entirely.
   *
   * So when the array is empty we ask the base repo which open PR this commit
   * heads. One extra call, only on that path, and only when a head SHA is
   * present — a same-repo PR never reaches it.
   *
   * Returns `undefined` rather than throwing on any failure: a PR we cannot
   * identify is exactly the situation before this fallback existed, and a
   * transient lookup error must not be louder than the event it was resolving.
   */
  private async prNumberForCheckPayload(
    payloadPrs: Array<{ number?: number }> | undefined,
    repoFullName: string | undefined,
    sha: string | undefined,
  ): Promise<number | undefined> {
    const fromPayload = payloadPrs?.[0]?.number;
    if (fromPayload) return fromPayload;
    if (!this.config.listOpenPrNumbersForHeadSha || !repoFullName || !sha) return undefined;
    const [owner, repo] = repoFullName.split("/");
    try {
      const numbers = await this.config.listOpenPrNumbersForHeadSha(owner, repo, sha);
      const found = numbers[0];
      if (found) {
        log.debug("Resolved a fork PR from its head SHA", {
          repoFullName,
          sha: sha.slice(0, 7),
          prNumber: found,
          ...(numbers.length > 1 ? { alsoHeads: numbers.slice(1) } : {}),
        });
      }
      return found;
    } catch (err) {
      log.warn("listOpenPrNumbersForHeadSha failed", {
        repoFullName,
        sha: sha.slice(0, 7),
        err,
      });
      return undefined;
    }
  }

  /**
   * Is the operator running `review.trigger: after-checks`? Only then does a
   * settled check suite on a PR neither check-outcome route claimed become a
   * `pr.checks_settled` event; every other mode has no consumer for it.
   */
  private afterChecks(): boolean {
    try {
      return this.config.reviewTrigger?.() === "after-checks";
    } catch {
      return false;
    }
  }

  private verifySignature(body: string, signature: string): boolean {
    // An empty key makes the HMAC computable by anyone, so it verifies nothing.
    // Boot refuses an App without a WEBHOOK_SECRET; this is the backstop.
    if (!this.config.webhookSecret) return false;
    const expected = "sha256=" + createHmac("sha256", this.config.webhookSecret)
      .update(body)
      .digest("hex");
    try {
      return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
    } catch {
      return false;
    }
  }

  private async normalize(
    githubEvent: string,
    action: string | undefined,
    payload: any,
    deliveryId: string
  ): Promise<EventEnvelope | null> {
    const repoFullName = payload.repository?.full_name;
    const sender = payload.sender?.login || "unknown";

    // Map GitHub event + action → our EventType
    let type: EventType | null = null;
    let issueNumber: number | undefined;
    let prNumber: number | undefined;
    let body = "";
    let title = "";
    let labels: string[] = [];
    let issueAuthor: string | undefined;
    let headSha: string | undefined;
    // The dependency discriminator, CARRIED rather than discarded. The
    // connector has to compute it to decide whether to emit at all; the router
    // used to pay an LLM classifier call to re-guess it from a prose sentence,
    // and got it wrong — see the `pr.checks_failed` case in `engine/router.ts`
    // (09-state-machine.md → D5).
    let isDependencyPr: boolean | undefined;
    /**
     * `pr.labeled` / `issue.labeled` only — the label just added, for
     * `review.requestLabel` and for the issue pipeline's stage entries.
     */
    let addedLabel: string | undefined;
    /** `pr.review_requested` only — who the review was asked of. */
    let requestedReviewer: string | undefined;

    switch (githubEvent) {
      case "issues":
        issueNumber = payload.issue?.number;
        body = payload.issue?.body || "";
        title = payload.issue?.title || "";
        labels = (payload.issue?.labels || []).map((l: any) => l.name);
        issueAuthor = payload.issue?.user?.login;
        if (action === "opened") type = "issue.opened";
        else if (action === "reopened") type = "issue.reopened";
        // A label was added to an issue. Mirrors the `pull_request` case below:
        // the router drops every label that is not a configured pipeline stage,
        // so this only ever reaches a dispatch when a stage really advanced.
        else if (action === "labeled") {
          const name = payload.label?.name;
          if (typeof name === "string" && name) {
            type = "issue.labeled";
            addedLabel = name;
          }
        }
        break;

      case "pull_request":
        prNumber = payload.pull_request?.number;
        issueNumber = prNumber; // PRs are issues too
        body = payload.pull_request?.body || "";
        title = payload.pull_request?.title || "";
        labels = (payload.pull_request?.labels || []).map((l: any) => l.name);
        issueAuthor = payload.pull_request?.user?.login;
        if (action === "opened") type = "pr.opened";
        // synchronize fires on every new commit pushed to the PR's branch.
        // We map it through so the pr-review workflow re-runs against the
        // new head SHA — without this, branch protection on the new SHA
        // sits with no `last-light/review` check after the first one.
        else if (action === "synchronize") type = "pr.synchronize";
        // reopened: closed-then-reopened PRs deserve a fresh look too.
        else if (action === "reopened") type = "pr.reopened";
        // A draft marked ready maps to `pr.opened` SEMANTICS — it is the moment
        // the PR first asks to be looked at. This is what un-defers a review
        // `review.skipDraft` held back; without it a PR opened as a draft and
        // later marked ready would get no webhook-driven review at all.
        else if (action === "ready_for_review") type = "pr.opened";
        // A label was added. The router drops every label that is not the
        // configured `review.requestLabel`, so this only ever reaches a
        // dispatch when somebody asked for a review by label.
        else if (action === "labeled") {
          const name = payload.label?.name;
          if (typeof name === "string" && name) {
            type = "pr.labeled";
            addedLabel = name;
          }
        }
        // Opportunistic (07 §7.1's caveat): GitHub App bot users are not
        // selectable in the reviewer picker, so `on-request` must NOT depend on
        // this — it costs almost nothing and future-proofs. The router discards
        // a request naming anybody else.
        else if (action === "review_requested") {
          const reviewer =
            payload.requested_reviewer?.login ??
            (payload.requested_team?.slug ? `team/${payload.requested_team.slug}` : undefined);
          if (reviewer) {
            type = "pr.review_requested";
            requestedReviewer = reviewer;
          }
        }
        break;

      case "issue_comment":
        issueNumber = payload.issue?.number;
        body = payload.comment?.body || "";
        title = payload.issue?.title || "";
        // Carry the parent issue's labels through — the router keys on
        // `security-scan` to divert comments on summary issues to the
        // security-feedback skill. Without this, every comment arrived
        // label-less and fell through to the build path.
        labels = (payload.issue?.labels || []).map((l: any) => l.name);
        issueAuthor = payload.issue?.user?.login;
        if (action === "created") type = "comment.created";
        // Detect if this is on a PR
        if (payload.issue?.pull_request) {
          prNumber = issueNumber;
        }
        break;

      case "pull_request_review":
        prNumber = payload.pull_request?.number;
        issueNumber = prNumber;
        body = payload.review?.body || "";
        title = payload.pull_request?.title || "";
        if (action === "submitted") type = "pr_review.submitted";
        break;

      case "pull_request_review_comment":
        prNumber = payload.pull_request?.number;
        issueNumber = prNumber;
        body = payload.comment?.body || "";
        title = payload.pull_request?.title || "";
        if (action === "created") type = "pr_review_comment.created";
        break;

      // "Re-run" / "Re-run all checks" on the PR's Checks tab. GitHub fires
      // check_run.rerequested (one check) or check_suite.rerequested (all) to
      // the App that owns the check. Map either to pr.synchronize so the runner
      // re-reviews the PR's current head — the same path a fresh push takes.
      // The associated PR comes from the event's `pull_requests[]`, falling back
      // to a head-SHA lookup for a fork PR, whose array is always empty — see
      // {@link prNumberForCheckPayload}. Without that fallback the Re-run button
      // on `last-light/review`, which is the documented manual escape hatch for
      // a stuck review, did nothing at all on exactly the PRs most likely to be
      // stuck. Other check_run/check_suite actions (created / completed /
      // requested, fired on every check) leave `type` null and are ignored. NOTE: requires the GitHub App to be subscribed to the "Check
      // run" / "Check suite" events — without that GitHub never delivers these.
      case "check_run":
        if (action === "rerequested" || action === "requested_action") {
          prNumber = await this.prNumberForCheckPayload(
            payload.check_run?.pull_requests,
            repoFullName,
            payload.check_run?.head_sha,
          );
          issueNumber = prNumber;
          if (prNumber) {
            // Re-running OUR OWN review check is an explicit review request,
            // not "the code changed". That distinction is what makes the
            // `on-request` placeholder check work as advertised: `neutral`
            // never blocks a merge and its Re-run button IS the affordance —
            // but only if pressing it overrides the mode, which `pr.synchronize`
            // (an attention event) would not.
            if (payload.check_run?.name === REVIEW_CHECK_NAME) {
              type = "pr.review_requested";
              requestedReviewer = this.config.botLogin;
            } else {
              type = "pr.synchronize";
            }
          }
        }
        break;

      case "check_suite":
        if (action === "rerequested") {
          prNumber = await this.prNumberForCheckPayload(
            payload.check_suite?.pull_requests,
            repoFullName,
            payload.check_suite?.head_sha,
          );
          issueNumber = prNumber;
          if (prNumber) type = "pr.synchronize";
        } else if (action === "completed") {
          // A PR's checks have moved. WHICH event that becomes is decided by
          // the AGGREGATE state of the head SHA — never by this suite's own
          // colour, which says only which check-reporting app happened to
          // finish last. A repo with several of them completes one suite at a
          // time, so the suite colour is the order CI settled in, and the three
          // routes below all care about the PR.
          //
          // That was the #1646 bug: the two arms were separate `else if`s on
          // the SUITE, each with its own aggregate test, and the green one
          // demanded `passing`. A PR with one failing job whose sibling suite
          // finished last landed in the green arm, computed `failing`, and was
          // dropped — while the failing suite, which the red arm would have
          // taken, had completed while the sibling was still running and read
          // `pending`. Nothing ever emitted; the `queued` review check sat
          // there until the PR was merged six hours later.
          //
          // We still look only at settled colours: `cancelled` / `neutral` /
          // `skipped` / `stale` say nothing happened and carry no aggregate
          // worth paying a round trip for.
          const suiteConclusion = payload.check_suite?.conclusion;
          const suiteRed = suiteConclusion === "failure" || suiteConclusion === "timed_out";
          const suiteGreen = suiteConclusion === "success";
          if (suiteRed || suiteGreen) {
            const sha: string | undefined = payload.check_suite?.head_sha;
            // The check_suite `pull_requests[]` entry is minimal (number/refs
            // only — no title or author). The head commit carries the useful
            // classifier signal instead: for a Dependabot PR the commit message
            // is the bump description ("Bump lodash from …") and the commit
            // author name is "dependabot[bot]". The router feeds these to the
            // classifier; the dispatcher later fetches the full PR for the fix.
            const headCommit = payload.check_suite?.head_commit;
            const commitAuthor: string = headCommit?.author?.name || "";
            const headBranch: string = payload.check_suite?.head_branch || "";
            // GATE: which red PRs may kick off the fix path at all. Commit
            // author OR branch prefix for the dependency case, so a
            // squashed/proxied bot commit still matches via its branch.
            //
            // A ROUTING HINT, not provenance. The commit author NAME and the
            // head branch are both chosen by whoever pushes, and the payload
            // carries no PR author, so this only picks which workflow to try.
            // The authority is the dispatch gate in `engine/pr-decisions.ts`:
            // `resolveMergeDisposition` refuses any PR whose GitHub-assigned
            // author is not in `dependencies.botLogins` (and any fork PR), and
            // `resolveFixDisposition` refuses fork PRs on the fix route. The
            // same applies to `isOurOwnPush` below.
            const isDependency =
              /^(dependabot|renovate)\[bot\]$/.test(commitAuthor) ||
              /^(dependabot|renovate)\//.test(headBranch);
            // ...plus a head commit WE pushed. `git-auth.ts` stamps
            // `user.name = <botName>[bot]` on the agent's own commits and the
            // check_suite payload carries the same field, so this is precisely
            // "did my fix work?" — the CI feedback loop `pr-fix` has never had
            // (it could push a fix and never learn whether the build went green,
            // because this event only ever fired for dependency PRs). It stays
            // bounded: it cannot fire for an ordinary human PR the bot has not
            // touched. It is nonetheless the one change here that can increase
            // run volume on non-dependency PRs — watch it after rollout.
            const isOurOwnPush = !!this.config.botLogin && commitAuthor === this.config.botLogin;
            // Nobody downstream wants this delivery — don't pay for the
            // aggregate read. An ordinary human PR under a mode with no
            // consumer for a settle event never makes the call.
            const wanted = isDependency || isOurOwnPush || this.afterChecks();
            // Resolved AFTER `wanted`, because for a fork PR this costs an API
            // call (`pull_requests[]` is empty unless the head branch is on the
            // base repo) and a delivery nobody consumes should cost nothing.
            const suitePr = wanted
              ? await this.prNumberForCheckPayload(
                  payload.check_suite?.pull_requests,
                  repoFullName,
                  sha,
                )
              : undefined;
            if (suitePr) {
              // Fire only once the head SHA has FULLY SETTLED, so a repo with
              // several check-reporting apps produces exactly one event per SHA
              // — the last suite to settle — rather than one per app. Absent a
              // wired client (standalone tests) the fallback keeps the legacy
              // per-suite behaviour, which is this suite's own colour.
              const settled = await this.settledConclusion(
                repoFullName,
                sha,
                suiteRed ? "failing" : "passing",
              );
              const title0 = (headCommit?.message || "").split("\n")[0];
              // FIX OUTRANKS REVIEW (09 → S2), and one envelope per delivery is
              // all `normalize()` can return — so the precedence below is not a
              // policy choice bolted on later, it is the shape of the pipeline.
              if (settled === "failing" && (isDependency || isOurOwnPush)) {
                prNumber = suitePr;
                issueNumber = prNumber;
                headSha = sha;
                type = "pr.checks_failed";
                title = title0 || title;
                issueAuthor = commitAuthor || issueAuthor;
                // The router routes on THIS, deterministically: dependency →
                // `dependabot-ci-fix`, everything else → `pr-fix`. Without it a
                // human's red PR would run a dependency-bump prompt, the
                // `dependency-*` label vocabulary and a `requires-human`
                // preflight it was never designed for.
                isDependencyPr = isDependency;
              } else if (settled === "passing" && isDependency) {
                // A green dependency PR goes to the MERGE route, not a review.
                // We deliberately do NOT fire this for every green PR — that
                // would flood the router with events for unrelated work.
                prNumber = suitePr;
                issueNumber = prNumber;
                headSha = sha;
                type = "pr.checks_passed";
                title = title0 || title;
                issueAuthor = commitAuthor || issueAuthor;
                isDependencyPr = true;
              } else if ((settled === "failing" || settled === "passing") && this.afterChecks()) {
                // Whatever the fix family did not claim, under `after-checks`,
                // is the canonical review settle: nothing is going to change
                // about this head, and the review can now say so. EITHER
                // COLOUR — "on settle, either colour" is the documented
                // contract (09 → S2, locked decision 14), a red result is
                // useful review input, and a PR we gave up on never goes green.
                prNumber = suitePr;
                issueNumber = prNumber;
                headSha = sha;
                type = "pr.checks_settled";
                title = title0 || title;
                isDependencyPr = isDependency;
              }
            }
          }
        }
        break;
    }

    if (!type) return null;

    const [owner, repo] = (repoFullName || "/").split("/");

    const reply = async (msg: string) => {
      if (this.config.replyFn && repoFullName && issueNumber) {
        await this.config.replyFn(owner, repo, issueNumber, msg);
      }
    };

    return {
      id: deliveryId,
      source: "github",
      type,
      repo: repoFullName,
      issueNumber,
      prNumber,
      headSha,
      isDependencyPr,
      addedLabel,
      requestedReviewer,
      sender,
      issueAuthor,
      // A bot sender reaches here only through the exemptions above (its own
      // stage labels, PR pushes, check suites). Carried through so the
      // router's bot-label-write filter and the build gate's already-built
      // guard see it for what it is.
      senderIsBot: isBotSenderOf(payload, this.config.botLogin),
      body,
      title,
      labels,
      authorAssociation: payload.comment?.author_association || payload.issue?.author_association || payload.pull_request?.author_association,
      raw: payload,
      reply,
      timestamp: new Date(),
    };
  }

  async start(): Promise<void> {
    // No-op: the HTTP listener is owned by main()'s shared server. Routes are
    // already registered on the shared app at construction time. This connector
    // stays registered purely so its `emit("event", …)` flows through the
    // ConnectorRegistry.
    log.info("Webhook routes registered on shared HTTP server");
  }

  async stop(): Promise<void> {
    // No-op: no server owned here to close.
  }
}

/**
 * Whether a delivery's sender is a bot: GitHub's `sender.type`, this App's own
 * login, or any `[bot]` login. The one classification both the connector's
 * bot filter and the envelope's `senderIsBot` use.
 */
/** The review a `pull_request_review` payload carries, when the bot's account wrote it. */
export function ownReviewOf(
  payload: any,
  botLogin: string,
): { owner: string; repo: string; prNumber: number; reviewId: number; state: string; commitId: string | null; body: string } | undefined {
  const login = String(payload?.review?.user?.login ?? "").toLowerCase();
  const bot = botLogin.toLowerCase();
  if (!login || !bot || login !== bot) return undefined;
  const [owner, repo] = String(payload?.repository?.full_name ?? "").split("/");
  const prNumber = Number(payload?.pull_request?.number);
  const reviewId = Number(payload?.review?.id);
  if (!owner || !repo || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !Number.isSafeInteger(reviewId) || reviewId <= 0) return undefined;
  const commitId = typeof payload.review.commit_id === "string" ? payload.review.commit_id : null;
  const body = typeof payload.review.body === "string" ? payload.review.body : "";
  return { owner, repo, prNumber, reviewId, state: String(payload.review.state ?? ""), commitId, body };
}

export function isBotSenderOf(payload: { sender?: { login?: string; type?: string } | null }, botLogin: string): boolean {
  const login = payload.sender?.login || "";
  return payload.sender?.type === "Bot" || login === botLogin || login.endsWith("[bot]");
}
