import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { emitAfter, type ChangeSignal } from "./change-signal.js";
import type { ApprovalStore, WorkflowApproval } from "./approval-store.js";
import type { TriggerActorType } from "./user-store.js";
import {
  nullsToUndefined,
  tablesOf,
  type OpSerializer,
  type StateClient,
  type StateDbc,
  type StateTables,
} from "./client.js";
import { changes } from "./dialect.js";
import { normalizeRepoRef, qualifiedRepoSql } from "./repo-ref.js";
import { logger } from "../logging/logger.js";

const log = logger("runs");

/**
 * Sort key that floats in-flight runs above everything else, ahead of the
 * `started_at DESC` tiebreak.
 *
 * This is a PAGINATION correctness fix, not a cosmetic one. The dashboard's
 * Live filter asks for `queued|running|paused`, and a cron fan-out enqueues a
 * whole batch at once — 30-40 rows whose `started_at` is newer than any run
 * currently executing. Ordered by date alone they filled the entire first page,
 * so the running work sat on page 2; and because the list hides queued rows by
 * default, the user saw an EMPTY Live tab while agents were mid-run. Sorting
 * client-side cannot fix that: the rows it would reorder were never fetched.
 *
 * `running` leads `paused` because a paused run already has its own surface
 * (the approval banner), so the top of the list is the place to see what is
 * actually moving. Everything terminal shares the last bucket and stays purely
 * chronological among itself, which is what the day/week ranges want.
 */
const ACTIVE_FIRST = ({ workflowRuns }: StateTables) => sql`CASE ${workflowRuns.status}
             WHEN 'running' THEN 0
             WHEN 'paused'  THEN 1
             WHEN 'queued'  THEN 2
             ELSE 3
           END`;

/**
 * The workflow engines THIS build drives (`durable`, below); a NULL `engine`
 * column is a run the retired YAML engine wrote.
 *
 * It exists for rollback (#435, decision 15): an image must treat a row of an
 * engine it does not know as somebody else's — never resume, admit, retry,
 * re-queue, approve, cancel or finish it, and never count it against the
 * concurrency cap — or rolling back would re-run another engine's run from
 * the top. The guard is a predicate on the lifecycle statements
 * themselves ({@link ownedRunSql}), so a caller cannot forget it; the few call
 * sites that would otherwise act silently also check {@link isOwnedRun} to say
 * why they refused.
 *
 * Reads that only DISPLAY or LOCK are deliberately unguarded: the dashboard
 * still lists a foreign run, and the PR run lock (`activeForTrigger`) still
 * sees it — a run this build can't drive still owns its workspace.
 *
 * `countRunning` is guarded ON PURPOSE, although a foreign `running` row looks
 * like it "uses a slot": in this build nothing executes it (one instance per
 * database; the engine that would is the one we rolled back from), so counting
 * it would only hold cap slots shut for the whole rollback window — two such
 * rows under `maxWorkflows: 2` and nothing here would ever start again.
 */
/**
 * `durable` is owned from the start: since the #435 Phase 3 cut-over it is
 * the only engine, and its dispatch is always wired (`bootDurable`). A row
 * with no engine is a YAML row: still "owned" (it can be displayed, cancelled
 * and is failed at boot by `retire-yaml-runs.ts`), never resumed.
 */
const BUILT_IN_ENGINES = ["durable"] as const;
const knownEngines: string[] = [...BUILT_IN_ENGINES];
export const KNOWN_RUN_ENGINES: readonly string[] = knownEngines;

/**
 * Declare that this process drives `engine`'s runs (#435: `"durable"`), so the
 * store's lifecycle ops, admission and boot recovery stop treating them as
 * foreign. Called ONLY where that engine's dispatch is wired too (`bootDurable`):
 * a build that claims an engine's rows without its admission branch would
 * admit runs it has no code to drive. Process-wide and idempotent.
 */
export function registerRunEngine(engine: string): void {
  if (!knownEngines.includes(engine)) knownEngines.push(engine);
}

/** Forget one engine: its runtime shut down (an in-process restart). */
export function unregisterRunEngine(engine: string): void {
  const i = knownEngines.indexOf(engine);
  if (i >= 0) knownEngines.splice(i, 1);
}

/** Tests only: back to the built-in engines; `{ none: true }` forgets every one (a build that owns none). */
export function resetRunEnginesForTest(opts: { none?: boolean } = {}): void {
  knownEngines.length = 0;
  if (!opts.none) knownEngines.push(...BUILT_IN_ENGINES);
}

/** True when this build owns (may drive) `run` — see {@link KNOWN_RUN_ENGINES}. */
export function isOwnedRun(run: Pick<WorkflowRun, "engine">): boolean {
  return run.engine == null || KNOWN_RUN_ENGINES.includes(run.engine);
}

/** The one user-facing explanation for refusing to act on a foreign-engine run. */
export function foreignEngineMessage(run: Pick<WorkflowRun, "engine" | "workflowName">): string {
  return (
    `This \`${run.workflowName}\` run belongs to the \`${run.engine}\` workflow engine, which this version of ` +
    `Last Light doesn't run (it was most likely started by a newer release before a rollback). ` +
    `It will continue once that release is deployed again.`
  );
}

/** Thrown by an atomic gate op asked to resolve a gate on a run another engine owns. */
export class ForeignEngineRunError extends Error {
  constructor(
    readonly runId: string,
    readonly engine: string,
  ) {
    super(`workflow run ${runId} is owned by the '${engine}' engine, which this version of Last Light does not run`);
    this.name = "ForeignEngineRunError";
  }
}

/**
 * Thrown by the gate-resolution ops when the approval/reply gate is no longer
 * `pending` — a racing responder (a second approve, or a reject) won the CAS
 * first. Callers distinguish this expected race from a real failure with
 * `instanceof`, which is sturdier than matching the message text (#519 review).
 * The message still contains "not pending" for existing substring assertions.
 */
export class ApprovalNotPendingError extends Error {
  constructor(
    readonly approvalId: string,
    kind: "approval" | "reply gate" = "approval",
  ) {
    super(`${kind} ${approvalId} is not pending (already resolved?)`);
    this.name = "ApprovalNotPendingError";
  }
}

/** The SQL twin of {@link isOwnedRun}, ANDed into every lifecycle statement. */
function ownedRunSql({ workflowRuns }: StateTables): SQL {
  return KNOWN_RUN_ENGINES.length
    ? (or(isNull(workflowRuns.engine), inArray(workflowRuns.engine, [...KNOWN_RUN_ENGINES])) as SQL)
    : isNull(workflowRuns.engine);
}

export interface PhaseHistoryEntry {
  phase: string;
  timestamp: string;
  success: boolean;
  summary?: string;
}

export interface WorkflowRun {
  id: string;
  workflowName: string;
  triggerId: string;
  /** GitHub org/user that owns {@link repo}. Stored as its own column so the
   *  runs list (which omits `context`) can compose the qualified `owner/repo`. */
  owner?: string;
  /**
   * BARE repo name (no owner) — kept path-safe for taskIds / workspace dirs.
   *
   * Normalized on the way in AND on the way back out (`state/repo-ref.ts`), so
   * a consumer can hand `(run.owner, run.repo)` to Octokit unsplit. Reach for
   * `qualifyRepo` when you need the user-facing `owner/repo`.
   */
  repo?: string;
  issueNumber?: number;
  /**
   * Who originally triggered this run (issue #205) — a GitHub login, a Slack
   * display name, or `cli`/`cron`. The run's value is the ORIGINAL trigger;
   * retry/cancel/approve actors land on the `executions` ledger, never
   * overwriting this. Free-text, joined to `users` on `login` for enrichment.
   */
  triggeredBy?: string;
  /** Coarse actor category for {@link triggeredBy}. */
  triggerActorType?: TriggerActorType;
  currentPhase: string;
  phaseHistory: PhaseHistoryEntry[];
  status: "queued" | "running" | "paused" | "succeeded" | "failed" | "cancelled";
  context?: Record<string, unknown>;
  /**
   * Mutable phase-to-phase state, merged at the top level by
   * `mergeScratch`. Distinct from `context` (which is the immutable trigger
   * input) — used by features like the socratic explore loop to accumulate
   * Q&A across reply-gate pauses.
   */
  scratch?: Record<string, unknown>;
  /**
   * Number of times `resumeOrphanedWorkflows` has re-dispatched this run
   * after a harness restart. Bounded by a small limit so a run that
   * crashes the host (e.g. agent OOM) is marked failed instead of
   * retried forever.
   */
  restartCount?: number;
  /** ISO time a queued run waiting for a usage-limit reset may be admitted again; null = now. */
  notBefore?: string;
  startedAt: string;
  /**
   * When the run last entered the admission `queued` state (#519). Re-stamped on
   * every enqueue (retry, k8s backpressure, approval-at-cap) so the TTL sweep
   * reads it — NOT `startedAt` — as the queue-wait clock, which is why a requeue
   * no longer rewrites the run's real start time. Absent for a run that never
   * queued and for rows predating the column; readers fall back to `startedAt`.
   */
  enqueuedAt?: string;
  /**
   * Admission order within the queue (#435): higher first, FIFO within a
   * priority. 0 for every run except one a gate decision (or a durable
   * `ctx.admit` park) re-queued, which is resuming work already started — so
   * it goes ahead of fresh runs, and the queue TTL never expires it. Reset to
   * 0 when the run is admitted.
   */
  admitPriority?: number;
  /** The OpenWorkflow run id of a durable run (#435). Never Last Light's identity — `id` is. */
  durableRunId?: string;
  /**
   * A signal owed to a durable run (#435): set with the gate decision that
   * re-queued it, delivered and cleared once admission has promoted it. A
   * `running` row that still carries one is a delivery a crash interrupted,
   * and the reconciler re-sends it.
   */
  wakeSignal?: string;
  /** The payload for {@link wakeSignal}. */
  wakeData?: unknown;
  /** `<engine>@<version>` that created the durable run, for the retired-version sweep. */
  engineVersion?: string;
  /**
   * When the run first went `running` (first admission, or creation for a run
   * created running). Set once, never re-stamped: it is what makes the start
   * observers fire once per run, however often the run re-enters the queue.
   */
  admittedAt?: string;
  updatedAt: string;
  finishedAt?: string;
  /**
   * The OTel trace this run was exported under (issue #255). A feedback signal
   * can land days after the run's span closed, so remembering where the trace
   * was is the only way to hang the score on the trace it grades rather than a
   * disconnected one. Absent whenever telemetry was disabled during the run.
   */
  traceId?: string;
  /** The `lastlight.workflow.run` span id — the parent a feedback span attaches to. */
  spanId?: string;
  /**
   * The workflow engine that owns this run. Absent = the retired YAML engine
   * (refused since #435 Phase 3: `retire-yaml-runs.ts`). A run
   * whose engine this build doesn't know is never driven here — see
   * {@link KNOWN_RUN_ENGINES}.
   */
  engine?: string;
  /**
   * Rolled-up totals across the run's executions (SUM of `cost_usd`,
   * input+output+cache-read+cache-write tokens, and sandbox CPU seconds). Populated only by {@link WorkflowRunStore.list}
   * for the dashboard's runs view via a LEFT JOIN on `executions`; absent on
   * single-run reads (`getRun`, which selects the row without the join).
   */
  totalCostUsd?: number;
  totalTokens?: number;
  totalCpuSeconds?: number;
  /** The largest single sandbox memory peak in the run — a MAX, never a sum. */
  peakMemoryBytes?: number;
}

/** A signal owed to a durable run, and its payload (#435). */
export interface RunWake {
  signal: string;
  data?: unknown;
}

/**
 * `admit_priority` values. Fresh runs queue at `normal`; a run re-queued to
 * RESUME work it already started (a gate decision, a durable capacity park)
 * goes ahead of them at `resume`, and the queue TTL never expires it.
 */
export const ADMIT_PRIORITY = { normal: 0, resume: 1 } as const;

/** What {@link WorkflowRunStore.markQueued} may set besides the status and the enqueue clock. */
interface QueueOpts {
  notBefore?: string | null;
  priority?: number;
  wake?: RunWake;
}

/** A non-agent phase marker folded into an atomic lifecycle op. */
export interface PhaseMarker {
  phase: string;
  summary?: string;
}

/** The row shape the builder returns for this table, before normalization. */
type RunRow = StateTables["workflowRuns"]["$inferSelect"];

/**
 * What {@link WorkflowRunStore.deserialize} accepts.
 *
 * A full row, or `list()`'s deliberately narrower projection — which omits the
 * two multi-MB JSON blobs (and trace/span, which no list consumer reads) and
 * adds the two roll-ups from its `executions` join. Everything the narrow
 * projection drops is therefore optional here.
 */
type RunRowLike = Pick<
  RunRow,
  "id" | "workflowName" | "triggerId" | "currentPhase" | "phaseHistory" | "status" | "startedAt" | "updatedAt"
> &
  Partial<RunRow> & {
    totalCostUsd?: number;
    totalTokens?: number;
    totalCpuSeconds?: number;
    peakMemoryBytes?: number;
  };

/**
 * Aggregate root for a workflow run's lifecycle. Owns the `workflow_runs`
 * table (including the `phase_history` JSON column) and the named, atomic
 * transitions a run moves through: create → pause-for-approval →
 * resume/finish, plus gate resolution and the socratic reply append.
 *
 * Carved out of the old `StateDb` god-class (issue #97). The deepening: every
 * multi-step mutation that previously lived as an un-guarded read-modify-write
 * chain in the old entry point, `admin/routes.ts` and the YAML phase executor is now a
 * single named operation wrapped in ONE transaction — a throw partway through
 * rolls the whole thing back, so a run can never be left marked `running` with
 * its gate unresolved (the hazard the issue calls out).
 *
 * Constructed with an injected {@link ApprovalStore}: an approval has no life
 * independent of its run, so the cross-table ops call the approval store's
 * single-table writes from inside this store's transaction, passing the
 * transaction handle as their trailing `dbc` argument. Both stores MUST be
 * built from the same client — a transaction is per-connection.
 *
 * Every op that opens a transaction runs through the injected
 * {@link OpSerializer}, the ONE connection-scoped mutex shared with
 * `TeamStore`: overlapping libsql interactive transactions fail in ways
 * `busy_timeout` cannot help with (it is connection-scoped, and the client
 * swaps connections after each transaction). Plain writes racing those
 * transactions are covered one layer down, by the client-level SQLite write
 * lock (`sqlite-write-lock.ts`) — which is why every write inside a
 * transaction callback must go through `tx`, never `this.client`.
 *
 * The long-running re-dispatch (`dispatchWorkflow`, which spawns a Docker
 * sandbox for minutes) is deliberately NOT part of any transaction here. The
 * atomic boundary is the DB mutations only; the caller dispatches after the
 * op returns.
 */
/**
 * Notified once a run reaches a TERMINAL status, whichever path took it there.
 *
 * There are two consumers: the `last-light/review` check run
 * (`src/engine/review-check.ts`) and the GitHub feedback-anchor discovery of
 * issue #255 — which is why observers are a LIST. They were a single slot
 * originally, and a second `setTerminalObserver` call would have silently
 * displaced the review check rather than failing loudly.
 *
 * 09-state-machine.md → S2 found that check
 * being completed inside a `.then()` chained onto an in-memory promise in
 * `dispatcher.ts` — so it stranded `in_progress` on every server restart
 * mid-review (i.e. **every deploy**), every queued-then-resumed run, every
 * `expireStaleRuns` cancellation and every crash. The fix is not routing but
 * DURABILITY: make the check a projection of persisted run state, resolved
 * wherever that state becomes terminal. Hanging the hook here rather than at
 * every `finishRun` call site is what makes the durable bridge's finish,
 * `expireQueued` and the admin cancel all resolve it for free — and what stops
 * a ninth call site being added without one.
 *
 * Contract: **synchronous, never throws, never re-enters the store.** It is
 * called after the row is written (outside any transaction), and an
 * implementation that needs I/O fires it and returns. One observer throwing
 * does not stop the others.
 */
export type TerminalRunObserver = (
  run: WorkflowRun,
  status: "succeeded" | "failed" | "cancelled",
) => void;

/**
 * Fired once per run, when it first becomes `running`: created running, or
 * admitted from the queue. Not on a resume from `paused` and not on a retry.
 * Same contract as {@link TerminalRunObserver}: synchronous, never throws,
 * never re-enters the store.
 */
export type StartRunObserver = (run: WorkflowRun) => void;

/**
 * Fired after {@link WorkflowRunStore.pauseForApproval} commits, with the run
 * (now `paused`) and the pending approval. Same contract as
 * {@link TerminalRunObserver}.
 */
export type ApprovalObserver = (run: WorkflowRun, approval: WorkflowApproval) => void;

/**
 * Match one `owner/repo` against a `workflow_runs` row, in SQL.
 *
 * Exists because callers filter by the qualified name while the table stores
 * the pair — `owner` + a BARE `repo` (see `state/repo-ref.ts`). That is the
 * rule, and `owner = ? AND repo = ?` is it. A bare filter value has no owner to
 * split off, so it matches `repo` alone.
 *
 * The trailing `OR repo = ?` is **legacy-row handling, not the rule** (issue
 * #279). Rows written before the backfill put the qualified string in `repo`
 * itself; the migration converges them and both write choke points keep new
 * ones honest, so this arm should match nothing on a migrated DB. It is kept
 * because a `SELECT` is not the place to discover that a backfill didn't run,
 * and because dropping a row from a filter is the failure mode that hides
 * things silently.
 */
function repoMatchClause({ workflowRuns }: StateTables, repo: string): SQL {
  const slash = repo.indexOf("/");
  if (slash > 0) {
    return or(
      and(
        eq(workflowRuns.owner, repo.slice(0, slash)),
        eq(workflowRuns.repo, repo.slice(slash + 1)),
      ),
      eq(workflowRuns.repo, repo),
    ) as SQL;
  }
  return eq(workflowRuns.repo, repo);
}

export class WorkflowRunStore {
  private approvals: ApprovalStore;
  private serialize: OpSerializer;
  private terminalObservers: TerminalRunObserver[] = [];
  private startObservers: StartRunObserver[] = [];
  private approvalObservers: ApprovalObserver[] = [];

  /**
   * Table objects for THIS client's dialect. Every method destructures what it
   * needs off this instead of importing from `schema/sqlite.js` — see
   * `client.ts` → {@link tablesOf} for why the cast alone cannot do it.
   */
  private readonly t: StateTables;

  constructor(
    private client: StateClient,
    deps: { approvals: ApprovalStore; serialize: OpSerializer; signal?: ChangeSignal },
  ) {
    this.approvals = deps.approvals;
    this.serialize = deps.serialize;
    this.t = tablesOf(client);
    // Every transition the board shows: a run appearing, moving phase,
    // pausing, resuming or finishing.
    if (deps.signal) {
      emitAfter(this, [
        "createRun",
        "appendPhase",
        "admitRun",
        "expireQueued",
        "finishRun",
        "cancelRun",
        "setPaused",
        "restorePaused",
        "setRunning",
        "restartRun",
        "requeue",
        "requeueRunning",
        "pauseForApproval",
        "resolveGateAndResume",
        "resolveGateAndFail",
        "resolveReplyGateAndResume",
        "requeueForAdmit",
        "resolveGateAndRequeue",
        "resolveReplyGateAndRequeue",
      ], deps.signal, "runs");
    }
  }

  /** Add a {@link TerminalRunObserver}. Wired at boot; order is registration order. */
  addTerminalObserver(fn: TerminalRunObserver): void {
    this.terminalObservers.push(fn);
  }

  /** Add a {@link StartRunObserver}. Wired at boot; order is registration order. */
  addStartObserver(fn: StartRunObserver): void {
    this.startObservers.push(fn);
  }

  /** Add an {@link ApprovalObserver}. Wired at boot; order is registration order. */
  addApprovalObserver(fn: ApprovalObserver): void {
    this.approvalObservers.push(fn);
  }

  /** Read the run once and hand it to every observer, swallowing per observer. */
  private async notifyRun(id: string, what: string, each: (run: WorkflowRun) => void, count: number): Promise<void> {
    if (count === 0) return;
    let run: WorkflowRun | null = null;
    try {
      run = await this.getRun(id);
    } catch (err: unknown) {
      log.warn(`Could not read a run for its ${what} observers`, { runId: id, err });
      return;
    }
    if (run) each(run);
  }

  private async notifyStart(id: string): Promise<void> {
    await this.notifyRun(
      id,
      "start",
      (run) => {
        for (const observe of this.startObservers) {
          try {
            observe(run);
          } catch (err: unknown) {
            log.warn("Start observer failed", { runId: id, err });
          }
        }
      },
      this.startObservers.length,
    );
  }

  private async notifyApproval(id: string, approval: WorkflowApproval): Promise<void> {
    await this.notifyRun(
      id,
      "approval",
      (run) => {
        for (const observe of this.approvalObservers) {
          try {
            observe(run, approval);
          } catch (err: unknown) {
            log.warn("Approval observer failed", { runId: id, err });
          }
        }
      },
      this.approvalObservers.length,
    );
  }

  /**
   * Fire the terminal observers for a row that has just been written. Swallows
   * everything, per observer: a terminal transition is already persisted by the
   * time we get here, no projection of it may undo that, and one projection
   * failing must not cost the others their notification.
   */
  private async notifyTerminal(
    id: string,
    status: "succeeded" | "failed" | "cancelled",
  ): Promise<void> {
    if (this.terminalObservers.length === 0) return;
    let run: WorkflowRun | null = null;
    try {
      run = await this.getRun(id);
    } catch (err: unknown) {
      log.warn("Could not read a terminal run for its observers", { runId: id, err });
      return;
    }
    if (!run) return;
    for (const observe of this.terminalObservers) {
      try {
        observe(run, status);
      } catch (err: unknown) {
        log.warn("Terminal observer failed", { runId: id, err });
      }
    }
  }

  /**
   * Read a run's `context` object for an app-side read-modify-write.
   *
   * The three context mutations in this store — the error annotation in
   * {@link expireQueued} and {@link flipFinished}, the error clear in
   * {@link restartRun} — used to be `json_patch` / `json_remove` SQL, which
   * Postgres has no equivalent for. `context` is a json-mode column, so the
   * builder hands the object over and takes one back and the merge is plain JS.
   * A missing row (or a NULL column) reads as `{}`, exactly what the
   * `COALESCE(context, '{}')` those statements opened with produced.
   */
  private async readContext(
    id: string,
    dbc: StateDbc = this.client,
  ): Promise<Record<string, unknown>> {
    const { workflowRuns } = this.t;
    const [row] = await dbc
      .select({ context: workflowRuns.context })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, id))
      .limit(1);
    return { ...(row?.context ?? {}) };
  }

  // ── Plain single-mutation operations ───────────────────────────

  /**
   * Create a new workflow run record.
   *
   * The (owner, BARE repo) invariant is enforced HERE rather than asked of
   * callers (issue #279) — a fixture, an eval harness or a future caller
   * passing `"owner/repo"` is split rather than stored as a third shape. See
   * `state/repo-ref.ts`.
   */
  async createRun(run: Omit<WorkflowRun, "phaseHistory" | "updatedAt">): Promise<void> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const ref = normalizeRepoRef(run.owner, run.repo);
    // `context` / `scratch` / `phase_history` are json-mode columns: hand them
    // the OBJECT. Pre-stringifying would double-encode, silently.
    await this.client.insert(workflowRuns).values({
      id: run.id,
      workflowName: run.workflowName,
      triggerId: run.triggerId,
      owner: ref.owner ?? null,
      repo: ref.repo ?? null,
      issueNumber: run.issueNumber ?? null,
      currentPhase: run.currentPhase,
      phaseHistory: [],
      status: run.status,
      context: run.context ?? null,
      scratch: run.scratch ?? null,
      startedAt: run.startedAt,
      // A fresh run created over-cap enters the queue at its start, so the TTL
      // clock begins there too; a run created `running` has no queue clock yet.
      enqueuedAt: run.enqueuedAt ?? (run.status === "queued" ? run.startedAt : null),
      admittedAt: run.admittedAt ?? (run.status === "running" ? now : null),
      updatedAt: now,
      triggeredBy: run.triggeredBy ?? null,
      triggerActorType: run.triggerActorType ?? null,
      engine: run.engine ?? null,
    });
    if (run.status === "running") await this.notifyStart(run.id);
  }

  /**
   * Top-level merge of `patch` into the workflow run's scratch state.
   * Loop iterations can append to `scratch.socratic.qa` without clobbering
   * other keys.
   *
   * Throws if `patch` is not JSON-serializable (e.g. it contains a BigInt) —
   * which is exactly how the atomic ops prove their rollback: Drizzle
   * serializes the json-mode column when it executes the UPDATE, so a poison
   * patch throws from the statement itself, before it has mutated anything.
   */
  async mergeScratch(
    id: string,
    patch: Record<string, unknown>,
    dbc: StateDbc = this.client,
  ): Promise<void> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const [row] = await dbc
      .select({ scratch: workflowRuns.scratch })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, id))
      .limit(1);
    if (!row) return;
    const merged = { ...(row.scratch ?? {}), ...patch };
    await dbc
      .update(workflowRuns)
      .set({ scratch: merged, updatedAt: now })
      .where(eq(workflowRuns.id, id));
  }

  /**
   * Remember which OTel trace this run is being exported under (issue #255).
   *
   * Deliberately NOT touching `updated_at`: this is bookkeeping about the run,
   * not activity on it, and the liveness checks that read `updated_at` would
   * otherwise see a heartbeat the run never produced.
   *
   * Write-once in practice (the run span opens exactly once), and harmless if
   * repeated — a resume re-opens a span under a new trace, and the newest trace
   * is the right one for a signal arriving now.
   */
  async setTraceContext(id: string, traceId: string, spanId: string): Promise<void> {
    const { workflowRuns } = this.t;
    await this.client
      .update(workflowRuns)
      .set({ traceId, spanId })
      .where(eq(workflowRuns.id, id));
  }

  /**
   * Update the current phase and append to phase history. This is the single
   * seam through which all phase-history writes flow (issue #97 defers the
   * full `phase_history`/`executions` reconciliation to a follow-up, but
   * routes every write through here so that future change touches one method
   * instead of ~10 call sites).
   */
  async appendPhase(
    id: string,
    phase: string,
    entry: PhaseHistoryEntry,
    dbc: StateDbc = this.client,
  ): Promise<void> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const [row] = await dbc
      .select({ phaseHistory: workflowRuns.phaseHistory })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, id))
      .limit(1);
    if (!row) return;
    const history: PhaseHistoryEntry[] = [...row.phaseHistory, entry];
    await dbc
      .update(workflowRuns)
      .set({ currentPhase: phase, phaseHistory: history, updatedAt: now })
      .where(eq(workflowRuns.id, id));
  }

  /** Get a single workflow run by ID */
  async getRun(id: string, dbc: StateDbc = this.client): Promise<WorkflowRun | null> {
    const { workflowRuns } = this.t;
    const [row] = await dbc
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.id, id))
      .limit(1);
    return row ? this.deserialize(row) : null;
  }

  /** Find the most recent active (running, paused, or queued) workflow run for a trigger */
  async getByTrigger(triggerId: string): Promise<WorkflowRun | null> {
    const { workflowRuns } = this.t;
    const [row] = await this.client
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.triggerId, triggerId),
          inArray(workflowRuns.status, ["queued", "running", "paused"]),
        ),
      )
      .orderBy(desc(workflowRuns.startedAt))
      .limit(1);
    return row ? this.deserialize(row) : null;
  }

  /**
   * True if any run of `workflowName` exists for this trigger, in ANY status.
   * Unlike `getByTrigger` (active runs only), this also sees a build that has
   * already succeeded/failed/cancelled — the signal the router uses to gate
   * reporter-driven re-triage to the pre-build window.
   */
  async hasRunForTrigger(triggerId: string, workflowName: string): Promise<boolean> {
    const { workflowRuns } = this.t;
    const [row] = await this.client
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(
        and(eq(workflowRuns.triggerId, triggerId), eq(workflowRuns.workflowName, workflowName)),
      )
      .limit(1);
    return !!row;
  }

  /**
   * The most recent run per trigger id, in ONE query per 200 ids.
   *
   * The board (`src/admin/board.ts`) joins a live list of open issues and pull
   * requests against our own run ledger, and the naive shape of that join is a
   * `getByTrigger` per card — fifty cards, fifty statements. This is the same
   * answer as one `IN (...)` ordered newest-first, reduced in JS by keeping the
   * first row seen per trigger. `idx_workflow_runs_trigger` is on
   * (`trigger_id`, `status`), so both the filter and the optional status
   * narrowing are covered.
   *
   * **Chunked at 200 ids per statement**, because both dialects bound the
   * number of bound parameters in one statement (SQLite's `SQLITE_MAX_VARIABLE_NUMBER`,
   * Postgres's 65535) and a board scoped to twenty busy repos can name more
   * cards than either wants in a single `IN`.
   *
   * **The projection is `list()`'s light column set** — never `context` or
   * `scratch`. Those are multi-MB on a build run, and a board that selected
   * them would pull tens of megabytes to render a status pill. Nothing the
   * board renders lives in either.
   */
  async latestForTriggers(
    triggerIds: string[],
    opts: { statuses?: string[]; workflowNames?: string[] } = {},
  ): Promise<Map<string, WorkflowRun>> {
    const { workflowRuns } = this.t;
    const out = new Map<string, WorkflowRun>();
    const ids = [...new Set(triggerIds.filter((id) => !!id))];
    if (ids.length === 0) return out;

    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const where: SQL[] = [inArray(workflowRuns.triggerId, chunk)];
      if (opts.statuses && opts.statuses.length > 0) {
        where.push(inArray(workflowRuns.status, opts.statuses));
      }
      if (opts.workflowNames && opts.workflowNames.length > 0) {
        where.push(inArray(workflowRuns.workflowName, opts.workflowNames));
      }
      const rows = await this.client
        .select({
          id: workflowRuns.id,
          workflowName: workflowRuns.workflowName,
          triggerId: workflowRuns.triggerId,
          owner: workflowRuns.owner,
          repo: workflowRuns.repo,
          issueNumber: workflowRuns.issueNumber,
          currentPhase: workflowRuns.currentPhase,
          phaseHistory: workflowRuns.phaseHistory,
          status: workflowRuns.status,
          restartCount: workflowRuns.restartCount,
          startedAt: workflowRuns.startedAt,
          updatedAt: workflowRuns.updatedAt,
          finishedAt: workflowRuns.finishedAt,
          triggeredBy: workflowRuns.triggeredBy,
          triggerActorType: workflowRuns.triggerActorType,
        })
        .from(workflowRuns)
        .where(and(...where))
        .orderBy(desc(workflowRuns.startedAt));

      // Newest first, so the first row seen for a trigger is its latest run.
      for (const row of rows) {
        const run = this.deserialize(row);
        if (!out.has(run.triggerId)) out.set(run.triggerId, run);
      }
    }
    return out;
  }

  /**
   * The most recent SUCCEEDED run of `workflowName` for this trigger, or null.
   * Unlike `getByTrigger` (active rows only), this reads terminal history: the
   * dependency-workflow dedup guard reads the winner's stored `context.headSha`
   * to skip re-assessing a PR at a head SHA it already handled.
   */
  async latestSucceededForTrigger(
    workflowName: string,
    triggerId: string,
  ): Promise<WorkflowRun | null> {
    const { workflowRuns } = this.t;
    const [row] = await this.client
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.triggerId, triggerId),
          eq(workflowRuns.workflowName, workflowName),
          eq(workflowRuns.status, "succeeded"),
        ),
      )
      .orderBy(desc(workflowRuns.startedAt))
      .limit(1);
    return row ? this.deserialize(row) : null;
  }

  /**
   * The most recent run for this trigger belonging to ANY of `workflowNames`,
   * in ANY status.
   *
   * Two things distinguish it from {@link latestSucceededForTrigger}:
   *
   * 1. **It keys on a FAMILY, not one workflow.** "How many times have we tried
   *    to fix this PR, and what did we try" is a fact about the pull request;
   *    which of `pr-fix` / `dependabot-ci-fix` happened to run is an
   *    implementation detail of how the event arrived — and routing genuinely
   *    varies (an `@bot fix this` comment on a red Dependabot PR is an LLM
   *    decision that can land on either). Under (workflow, PR) keying that PR
   *    would get a second, empty attempt counter: attempt resets to 1,
   *    `{{priorAttempts}}` renders blank, and the budget silently doubles.
   *    See 09-state-machine.md → S1 ("Identity").
   * 2. **It does not filter on success.** A crashed run has to be VISIBLE, so
   *    the caller can decide it consumed no attempt. Filtering it out here
   *    would make a crash look like "no prior attempt" and re-arm the loop
   *    from zero.
   */
  async latestForTrigger(
    workflowNames: string[],
    triggerId: string,
  ): Promise<WorkflowRun | null> {
    const { workflowRuns } = this.t;
    if (workflowNames.length === 0) return null;
    const [row] = await this.client
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.triggerId, triggerId),
          inArray(workflowRuns.workflowName, workflowNames),
        ),
      )
      .orderBy(desc(workflowRuns.startedAt))
      .limit(1);
    return row ? this.deserialize(row) : null;
  }

  /**
   * The oldest still-live (queued / running / paused) run for this trigger
   * among `workflowNames` — the PR-scoped run lock (09-state-machine.md → S4).
   *
   * Oldest-first deliberately: the answer to "who holds the lock" must be the
   * incumbent, not whichever row sorted last.
   *
   * `paused` counts. A paused run still owns its sandbox workspace, and the fix
   * family now SHARES one workspace per PR — letting a second workflow in
   * would have two agents fetch/reset/push the same branch through the same
   * directory.
   */
  async activeForTrigger(
    workflowNames: string[],
    triggerId: string,
  ): Promise<WorkflowRun | null> {
    const { workflowRuns } = this.t;
    if (workflowNames.length === 0) return null;
    const [row] = await this.client
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.triggerId, triggerId),
          inArray(workflowRuns.workflowName, workflowNames),
          inArray(workflowRuns.status, ["queued", "running", "paused"]),
        ),
      )
      .orderBy(asc(workflowRuns.startedAt))
      .limit(1);
    return row ? this.deserialize(row) : null;
  }

  /**
   * Every run for this trigger that has been ADMITTED and not finished —
   * `running`, or `paused` at a gate — oldest first. Admission's half of the PR
   * run lock (#435 Phase 6, slice 2f) picks the holder out of these (which of
   * them are PR-scoped is a catalog question the store cannot answer: a run's
   * workflow may since have been disabled or removed). Unlike
   * {@link activeForTrigger} it ignores `queued` rows, which are the waiters,
   * not the holder, and it sees only runs this build OWNS
   * ({@link ownedRunSql}): a foreign engine's `running` row is never driven
   * here, so it would never finish and would hold the PR for the whole
   * rollback window.
   */
  async startedForTrigger(triggerId: string): Promise<WorkflowRun[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.triggerId, triggerId),
          inArray(workflowRuns.status, ["running", "paused"]),
          ownedRunSql(this.t),
        ),
      )
      .orderBy(asc(workflowRuns.startedAt));
    return rows.map((r) => this.deserialize(r));
  }

  /**
   * The most recent SUCCEEDED run of EACH of `workflowNames` for this trigger,
   * keyed by workflow name. Absent keys mean "never succeeded here".
   *
   * Feeds the "already assessed at this head SHA" dedup, which is per-workflow
   * on purpose even though the fix ATTEMPT counter is per-family: `pr-fix`
   * having succeeded at a SHA says nothing about whether `dependabot-pr-merge`
   * has assessed it. One small indexed lookup per name — the set is four.
   */
  async latestSucceededForTriggers(
    workflowNames: string[],
    triggerId: string,
  ): Promise<Record<string, WorkflowRun>> {
    const out: Record<string, WorkflowRun> = {};
    for (const name of workflowNames) {
      const run = await this.latestSucceededForTrigger(name, triggerId);
      if (run) out[name] = run;
    }
    return out;
  }

  /** List all active (queued, running, or paused) workflow runs */
  async listActive(): Promise<WorkflowRun[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .select()
      .from(workflowRuns)
      .where(inArray(workflowRuns.status, ["queued", "running", "paused"]))
      .orderBy(desc(workflowRuns.startedAt));
    return rows.map((r) => this.deserialize(r));
  }

  /** List recent workflow runs, ordered by start time descending */
  async listRecent(limit = 20): Promise<WorkflowRun[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .select()
      .from(workflowRuns)
      .orderBy(desc(workflowRuns.startedAt))
      .limit(limit);
    return rows.map((r) => this.deserialize(r));
  }

  /**
   * List workflow runs with pagination + filters. Returns the page slice
   * AND the post-filter total so the dashboard knows how many remain.
   *
   * - sinceIso filters `started_at >= sinceIso` (used for the header date range).
   * - workflowName filters by exact `workflow_name`.
   * - statuses filters to one of the workflow statuses (`running`, `paused`,
   *   `succeeded`, `failed`, `cancelled`). Used for the dashboard's "live"
   *   filter, which maps to ['running','paused'].
   */
  async list(
    opts: {
      limit?: number;
      offset?: number;
      sinceIso?: string;
      workflowName?: string;
      repo?: string;
      /**
       * Restrict to a SET of repos — the dashboard's per-repo visibility scope
       * (issue #169), where a user's GitHub teams resolve to several repos at
       * once. Plural sibling of `repo`, matched with the same both-shapes rule;
       * an empty array means "no rows", which the caller must avoid by not
       * passing it. Ignored when `repo` is also set (the single-repo Repos tab
       * is the narrower ask).
       */
      repos?: string[];
      statuses?: string[];
    } = {},
  ): Promise<{ runs: WorkflowRun[]; total: number }> {
    const { workflowRuns, executions } = this.t;
    const limit = opts.limit ?? 20;
    const offset = opts.offset ?? 0;

    const where: SQL[] = [];
    if (opts.sinceIso) where.push(gte(workflowRuns.startedAt, opts.sinceIso));
    if (opts.workflowName) where.push(eq(workflowRuns.workflowName, opts.workflowName));
    if (opts.repo) {
      where.push(repoMatchClause(this.t, opts.repo));
    } else if (opts.repos && opts.repos.length > 0) {
      // OR the per-repo clauses. Not an `IN (...)`, because the column doesn't
      // hold the value being matched — see `repoMatchClause`.
      where.push(or(...opts.repos.map((r) => repoMatchClause(this.t, r))) as SQL);
    }
    if (opts.statuses && opts.statuses.length > 0) {
      where.push(inArray(workflowRuns.status, opts.statuses));
    }
    const whereClause = where.length > 0 ? and(...where) : undefined;

    const [counted] = await this.client
      .select({ c: count() })
      .from(workflowRuns)
      .where(whereClause);
    const total = counted?.c ?? 0;

    // A per-run token/cost roll-up, LEFT JOINed (indexed by
    // `idx_executions_workflow_run`). `agg` only exposes `workflow_run_id` +
    // the four roll-ups, so nothing here collides with `workflow_runs`.
    const agg = this.client
      .select({
        workflowRunId: executions.workflowRunId,
        totalCostUsd: sql<number>`SUM(COALESCE(${executions.costUsd}, 0))`.as("total_cost_usd"),
        totalTokens: sql<number>`SUM(COALESCE(${executions.inputTokens}, 0)
                      + COALESCE(${executions.outputTokens}, 0)
                      + COALESCE(${executions.cacheReadInputTokens}, 0)
                      + COALESCE(${executions.cacheCreationInputTokens}, 0))`.as("total_tokens"),
        totalCpuSeconds: sql<number>`SUM(COALESCE(${executions.cpuSeconds}, 0))`.as("total_cpu_seconds"),
        peakMemoryBytes: sql<number>`MAX(COALESCE(${executions.peakMemoryBytes}, 0))`.as("max_peak_memory_bytes"),
      })
      .from(executions)
      .where(isNotNull(executions.workflowRunId))
      .groupBy(executions.workflowRunId)
      .as("agg");

    // Explicit column list — the heavy JSON blobs (`context`, `scratch`)
    // can each be many MB on long-running build runs and
    // the dashboard list view doesn't read them. Returning them turned a
    // 20-row page into a 14MB payload. The single-row endpoint
    // (`getRun`) still selects the whole row so the detail panel keeps
    // it when the user picks one.
    const rows = await this.client
      .select({
        id: workflowRuns.id,
        workflowName: workflowRuns.workflowName,
        triggerId: workflowRuns.triggerId,
        owner: workflowRuns.owner,
        repo: workflowRuns.repo,
        issueNumber: workflowRuns.issueNumber,
        currentPhase: workflowRuns.currentPhase,
        phaseHistory: workflowRuns.phaseHistory,
        status: workflowRuns.status,
        restartCount: workflowRuns.restartCount,
        startedAt: workflowRuns.startedAt,
        updatedAt: workflowRuns.updatedAt,
        finishedAt: workflowRuns.finishedAt,
        triggeredBy: workflowRuns.triggeredBy,
        triggerActorType: workflowRuns.triggerActorType,
        totalCostUsd: sql<number>`COALESCE(${agg.totalCostUsd}, 0)`,
        totalTokens: sql<number>`COALESCE(${agg.totalTokens}, 0)`,
        totalCpuSeconds: sql<number>`COALESCE(${agg.totalCpuSeconds}, 0)`,
        peakMemoryBytes: sql<number>`COALESCE(${agg.peakMemoryBytes}, 0)`,
      })
      .from(workflowRuns)
      .leftJoin(agg, eq(agg.workflowRunId, workflowRuns.id))
      .where(whereClause)
      .orderBy(ACTIVE_FIRST(this.t), desc(workflowRuns.startedAt))
      .limit(limit)
      .offset(offset);

    return {
      runs: rows.map((r) => this.deserialize(r)),
      total,
    };
  }

  /**
   * Count workflow runs with status 'running'. Excludes 'queued' and 'paused'
   * since those are not holding a sandbox slot. Used by the concurrency cap
   * (issue #172) to decide whether to queue a fresh run.
   */
  async countRunning(): Promise<number> {
    const { workflowRuns } = this.t;
    const [row] = await this.client
      .select({ c: count() })
      .from(workflowRuns)
      .where(and(eq(workflowRuns.status, "running"), ownedRunSql(this.t)));
    return row?.c ?? 0;
  }

  /**
   * List all queued runs in admission order: `admit_priority` descending, then
   * FIFO on the enqueue clock. Used by the admission controller to pick the next
   * run to promote and to perform TTL expiry. While every priority is 0 (every
   * YAML run) this is exactly the old FIFO.
   */
  async listQueued(): Promise<WorkflowRun[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.status, "queued"), ownedRunSql(this.t)))
      // FIFO on the ENQUEUE clock, not the run's start — `admitNext` promotes
      // `queued[0]`, so ordering by `started_at` (now preserved across requeues)
      // would let a requeued run with an old start jump ahead of runs queued
      // earlier. COALESCE falls back to `started_at` for rows predating the
      // column, matching the pre-split order.
      .orderBy(
        desc(workflowRuns.admitPriority),
        asc(sql`COALESCE(${workflowRuns.enqueuedAt}, ${workflowRuns.startedAt})`),
      );
    return rows.map((r) => this.deserialize(r));
  }

  /**
   * CAS: transition a queued run to running. Returns the number of rows changed
   * (1 = winner, 0 = already admitted or run not found). The guard
   * `WHERE status = 'queued'` prevents double-admission when the event-driven
   * and periodic paths race.
   *
   * Does NOT touch started_at or restart_count — those stay at their enqueue
   * values so TTL sweep can detect staleness and dashboards show enqueue time.
   * Clears `not_before` and `admit_priority`: both describe THIS wait, and a
   * later requeue (k8s backpressure, an approval at cap) must not inherit
   * them. The pending wake is left for the admitter to deliver and clear.
   *
   * The FIRST admission also stamps `admitted_at`, in the same statement as the
   * status flip (`AND admitted_at IS NULL`), and only that one fires the start
   * observers. If it changes nothing, the plain CAS runs and fires nothing.
   * The flip and the stamp are one write, so they can't come apart and leave a
   * run `running` with nothing dispatching it. Every later re-entry to the
   * queue (approval-resume, a quota requeue, a restart) comes back through here
   * (#519) without reporting the run as started again.
   */
  async admitRun(id: string): Promise<number> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const queued = and(eq(workflowRuns.id, id), eq(workflowRuns.status, "queued"), ownedRunSql(this.t));
    const first = await this.client
      .update(workflowRuns)
      .set({ status: "running", updatedAt: now, notBefore: null, admitPriority: 0, admittedAt: now })
      .where(and(queued, isNull(workflowRuns.admittedAt)));
    if (changes(first) === 1) {
      await this.notifyStart(id);
      return 1;
    }
    const result = await this.client
      .update(workflowRuns)
      .set({ status: "running", updatedAt: now, notBefore: null, admitPriority: 0 })
      .where(queued);
    return changes(result);
  }

  /**
   * CAS: transition a queued run to cancelled, recording the reason in
   * context.error. Returns the number of rows changed (1 on success, 0 if the
   * run was no longer queued). Used by the TTL sweep in the admission
   * controller to drop stale queued runs.
   *
   * The context annotation is an app-side read-modify-write (see
   * {@link readContext}), but the write still carries the whole compare-and-set
   * in its own `WHERE`, so the rows-affected count keeps its exact meaning. The
   * read cannot go stale underneath it either: nothing else writes the context
   * of a run that is still `queued`, and a run that stopped being queued loses
   * the CAS.
   */
  async expireQueued(id: string, reason: string): Promise<number> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const context = { ...(await this.readContext(id)), error: reason };
    const changed = changes(
      await this.client
        .update(workflowRuns)
        .set({ status: "cancelled", finishedAt: now, updatedAt: now, context })
        .where(and(eq(workflowRuns.id, id), eq(workflowRuns.status, "queued"), ownedRunSql(this.t))),
    );
    // A queued run that expires never ran a phase, but it may already own a
    // `last-light/review` check — the whole point of hanging the projection off
    // the terminal transition is that this path resolves it for free.
    if (changed === 1) await this.notifyTerminal(id, "cancelled");
    return changed;
  }

  /** Distinct workflow_name values, sorted alphabetically. */
  async distinctNames(): Promise<string[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .selectDistinct({ workflowName: workflowRuns.workflowName })
      .from(workflowRuns)
      .orderBy(asc(workflowRuns.workflowName));
    return rows.map((r) => r.workflowName);
  }

  /**
   * Per-repo run activity — one row per distinct `owner/repo`, with the run
   * count and the most-recent `started_at`. Powers the dashboard's Repos tab,
   * which annotates the managed-repo list with recent activity and sorts by it.
   * Ordered newest-activity first.
   *
   * The `repo` key is the QUALIFIED `owner/repo` (owner-less rows fall back to
   * the bare name) so it aligns with `getManagedRepos()` and the artifact-store
   * slugs the `/repos` endpoint unions it against — without this a repo splits
   * into two rows (bare-with-runs vs qualified-managed-with-zero).
   *
   * That join is the one in `state/repo-ref.ts`, expressed in SQL so it groups
   * correctly: two rows for the same repo that disagree about shape collapse
   * into one bucket here rather than after the fact.
   */
  async distinctRepos(): Promise<{ repo: string; runCount: number; lastRunAt: string }[]> {
    const { workflowRuns } = this.t;
    const qualified = qualifiedRepoSql(workflowRuns.owner, workflowRuns.repo, "bare");
    const lastRunAt = sql<string>`MAX(${workflowRuns.startedAt})`;
    return this.client
      .select({ repo: sql<string>`${qualified}`, runCount: count(), lastRunAt })
      .from(workflowRuns)
      .where(and(isNotNull(workflowRuns.repo), ne(workflowRuns.repo, "")))
      .groupBy(qualified)
      .orderBy(desc(lastRunAt));
  }

  /**
   * What Last Light did for ONE repo since `sinceIso` — a count per
   * (workflow, status) pair. The bot half of the weekly digest.
   *
   * Grouped in SQL rather than fetched-and-counted because a busy repo's week
   * is hundreds of rows and the digest wants six numbers. Filtered on the
   * QUALIFIED repo for the same reason `distinctRepos` groups on it: rows
   * written before the owner/repo backfill carry `owner/repo` in the repo
   * column, and a bare-name filter silently misses every one of them.
   */
  async summarizeRepoActivity(
    owner: string,
    repo: string,
    sinceIso: string,
  ): Promise<{ workflowName: string; status: string; count: number }[]> {
    const { workflowRuns } = this.t;
    const qualified = qualifiedRepoSql(workflowRuns.owner, workflowRuns.repo, "bare");
    return this.client
      .select({
        workflowName: workflowRuns.workflowName,
        status: workflowRuns.status,
        count: count(),
      })
      .from(workflowRuns)
      .where(and(eq(qualified, `${owner}/${repo}`), gte(workflowRuns.startedAt, sinceIso)))
      .groupBy(workflowRuns.workflowName, workflowRuns.status);
  }

  /**
   * How many runs of `workflowName` started for `repo` since `sinceIso`.
   *
   * The autonomy pipeline's per-repo day quota (`maxBuildsPerRepoPerDay`) reads
   * this with `sinceIso` = the start of the UTC day. Deliberately counts runs in
   * EVERY status: a build that failed, was cancelled or crashed still spent the
   * money and still consumed the repo's allowance for the day, so excluding it
   * would let a repo whose builds keep failing loop all day inside its quota —
   * exactly the case the quota exists for.
   *
   * A `count()` aggregate, not a fetch-and-length: the caller wants a number,
   * and `list()`'s own shape is a warning about how big these rows get
   * (`context`/`scratch` run to multi-MB on build runs).
   *
   * `repoMatchClause`, not `qualifiedRepoSql`, for the both-shapes reason
   * documented on that helper — the create path stores `repo` BARE with `owner`
   * beside it, while older rows carry the qualified `owner/repo` in one column,
   * and only the OR of the two matches both. It also keeps the predicate as
   * plain column equality rather than a computed CASE, so it can be satisfied
   * by an index rather than a scan.
   *
   * Covered by `idx_workflow_runs_name_started` (`workflow_name`,
   * `started_at DESC`) — the two selective predicates, leading column first.
   * The repo pair is the residual filter over that slice, which is the right
   * way round: one workflow's runs since midnight is already a handful of rows.
   */
  async countRunsForRepoSince(
    workflowName: string,
    repo: string,
    sinceIso: string,
  ): Promise<number> {
    const { workflowRuns } = this.t;
    const [row] = await this.client
      .select({ c: count() })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.workflowName, workflowName),
          gte(workflowRuns.startedAt, sinceIso),
          repoMatchClause(this.t, repo),
        ),
      );
    return row?.c ?? 0;
  }

  /**
   * Mark a workflow run as finished. Plain status flip when called with
   * neither an `error` nor a `terminalMarker`; with either, the work spans two
   * statements — the phase-history append and/or the `context.error`
   * read-modify-write, plus the status flip — so it runs in ONE transaction
   * and the dashboard never sees the terminal phase without the finished
   * status, or vice versa.
   *
   * A `paused` run is NEVER flipped to `succeeded`. Paused means a human still
   * owes this run an answer; the approval path flips it back to `running`
   * before any phase continues, so a `succeeded` aimed at a paused row can only
   * be a caller that mistook a gate stop (`success: true, paused: true`) for a
   * finish. Honouring it would strand the pending approval and fire the
   * terminal observers, which advance the issue's stage label past the gate.
   * Failing or cancelling a paused run stays legal — that is how a rejection
   * and a dashboard cancel end one.
   *
   * A finished run (`succeeded` / `failed` / `cancelled`) is never finished
   * again (see {@link flipFinished}); a retry re-opens one through
   * `resumeRun`, not here. Returns whether the row flipped: only the caller
   * that flipped it owns the finish's side effects (completion posts).
   */
  async finishRun(
    id: string,
    status: "succeeded" | "failed" | "cancelled",
    opts: { error?: string; terminalMarker?: PhaseMarker } = {},
  ): Promise<boolean> {
    const apply = async (dbc: StateDbc): Promise<boolean> => {
      // Flip FIRST so a refused flip leaves no terminal marker behind; the
      // order is invisible outside the transaction.
      const flipped = await this.flipFinished(id, status, opts.error, dbc);
      if (flipped && opts.terminalMarker) {
        await this.appendPhase(
          id,
          opts.terminalMarker.phase,
          {
            phase: opts.terminalMarker.phase,
            timestamp: new Date().toISOString(),
            success: true,
            summary: opts.terminalMarker.summary,
          },
          dbc,
        );
      }
      return flipped;
    };
    const flipped =
      opts.terminalMarker || opts.error !== undefined
        ? await this.serialize(() => this.client.transaction(async (tx) => apply(tx)))
        : await apply(this.client);
    if (!flipped) {
      log.warn("Refused to finish a run: it is paused for a human, already finished, or owned by another engine", {
        runId: id,
        status,
      });
      return false;
    }
    // AFTER the transaction commits — the observer reads the row back.
    await this.notifyTerminal(id, status);
    return true;
  }

  /**
   * Returns `false` — writing nothing — when `status` is `succeeded` and the row
   * is `paused` (see {@link finishRun}), or when the row is already finished
   * (`succeeded` / `failed` / `cancelled`). A finish is final, so it happens
   * once: the bridge's settle and its reconciler sweep can both see one
   * engine run end, and the second flip used to append a second terminal
   * marker and post the run's closing messages twice. A cancel is final in
   * the same way: the phase a cancel kills
   * (a superseding review kills the run's sandbox) comes back failed, and the
   * runner's `failWorkflow` used to flip the row to `failed`. The scheduler's
   * cancel check at the next phase then saw `failed`, not `cancelled`, and the
   * dead run carried on through its remaining phases.
   *
   * The refusal is a predicate on the UPDATE itself, not a read before it: on
   * Postgres a `cancelRun` committing between a read and a write would still be
   * overwritten. `RETURNING` says whether the row flipped — the rows the
   * statement wrote, not a driver's affected-row count.
   */
  private async flipFinished(
    id: string,
    status: "succeeded" | "failed" | "cancelled",
    error?: string,
    dbc: StateDbc = this.client,
  ): Promise<boolean> {
    const { workflowRuns } = this.t;
    // A finished row is never finished again: two callers can see the same
    // engine run end (the bridge's post-execution settle and its reconciler
    // sweep), and a second flip appended a second terminal marker and fired
    // the terminal observers (and the caller's completion posts) twice.
    const finished: WorkflowRun["status"][] = ["succeeded", "failed", "cancelled"];
    const refusedFrom: WorkflowRun["status"][] = status === "succeeded" ? [...finished, "paused"] : finished;
    const now = new Date().toISOString();
    const patch: Partial<StateTables["workflowRuns"]["$inferInsert"]> = {
      status,
      finishedAt: now,
      updatedAt: now,
    };
    // Only annotate the context when there is an error to record — the SQL this
    // replaces expressed that as `CASE WHEN ? IS NOT NULL`, leaving the column
    // untouched otherwise.
    if (error !== undefined) patch.context = { ...(await this.readContext(id, dbc)), error };
    const flipped = await dbc
      .update(workflowRuns)
      .set(patch)
      .where(
        and(eq(workflowRuns.id, id), notInArray(workflowRuns.status, refusedFrom), ownedRunSql(this.t)),
      )
      .returning({ id: workflowRuns.id });
    return flipped.length > 0;
  }

  /**
   * Cancel a workflow run. Returns whether the row flipped — `false` for a run
   * another engine owns ({@link KNOWN_RUN_ENGINES}), which is left untouched.
   */
  async cancelRun(id: string): Promise<boolean> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const flipped = await this.client
      .update(workflowRuns)
      .set({ status: "cancelled", updatedAt: now, finishedAt: now })
      .where(and(eq(workflowRuns.id, id), ownedRunSql(this.t)))
      .returning({ id: workflowRuns.id });
    if (flipped.length === 0) return false;
    await this.notifyTerminal(id, "cancelled");
    return true;
  }

  /** Pause a workflow run (waiting for approval) */
  async setPaused(id: string, dbc: StateDbc = this.client): Promise<void> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    await dbc
      .update(workflowRuns)
      .set({ status: "paused", updatedAt: now })
      .where(and(eq(workflowRuns.id, id), ownedRunSql(this.t)));
  }

  /**
   * Put a run wrongly finished at an approval gate back to `paused`: one that
   * reads `succeeded` while its `currentPhase` is still the `waiting_approval`
   * marker. The retired YAML runner's resume path once stamped gate stops that
   * way, which left the approval unanswerable. Nothing calls this since the
   * YAML engine went (#435 slice 4c): a candidate for deletion. CAS-guarded on exactly that shape, so a run
   * that genuinely completed is never touched; returns rows changed.
   */
  async restorePaused(id: string): Promise<number> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const result = await this.client
      .update(workflowRuns)
      .set({ status: "paused", finishedAt: null, updatedAt: now })
      .where(
        and(
          eq(workflowRuns.id, id),
          eq(workflowRuns.status, "succeeded"),
          eq(workflowRuns.currentPhase, "waiting_approval"),
          ownedRunSql(this.t),
        ),
      );
    return changes(result);
  }

  /** Resume a paused workflow run (set back to running) */
  async setRunning(id: string, dbc: StateDbc = this.client): Promise<void> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    await dbc
      .update(workflowRuns)
      .set({ status: "running", updatedAt: now })
      .where(and(eq(workflowRuns.id, id), ownedRunSql(this.t)));
  }

  /**
   * Restart a FAILED or CANCELLED run so it can be retried from where it
   * stopped. Unlike {@link setRunning} this also clears the terminal markers the
   * stop left behind — `finished_at` and the `context.error` string
   * (`flipFinished` / `expireQueued` wrote it) — so the row reads live again
   * rather than "failed at …" / "dropped from queue …". The taskId, branch,
   * scratch and phase_history are all preserved. This was the retired YAML
   * runner's ledger-driven retry; a durable retry is a NEW run
   * (`DurableBridge.retry`), so only tests call this now.
   *
   * `cancelled` is retryable because it covers two recoverable cases — a run
   * TTL-dropped from the queue after a server death, and a manual dashboard
   * cancel — neither of which is a permanent verdict. Guarded by
   * `WHERE status IN ('failed','cancelled')` and returns the changed-row count
   * so the caller can make retry a compare-and-set: a second concurrent retry
   * click sees 0 rows changed and does NOT dispatch again.
   *
   * Clearing the error is an app-side read-modify-write now (see
   * {@link readContext}); the CAS still rides on this one UPDATE, and a run in a
   * terminal status has no other writer to race the read against.
   */
  async restartRun(id: string): Promise<number> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const context = await this.readContext(id);
    delete context.error;
    const restart = {
      status: "running" as const,
      finishedAt: null,
      updatedAt: now,
      restartCount: sql`COALESCE(${workflowRuns.restartCount}, 0) + 1`,
      context,
      // A retried run starts clean: no usage-limit wait, no queue priority,
      // and no wake owed to the attempt that ended.
      notBefore: null,
      admitPriority: 0,
      wakeSignal: null,
      wakeData: null,
    };
    const restartable = and(
      eq(workflowRuns.id, id),
      inArray(workflowRuns.status, ["failed", "cancelled"]),
      ownedRunSql(this.t),
    );
    // A restart goes straight to `running`, not through admission, so it stamps
    // the first admission itself: a run TTL-dropped from the queue before it was
    // ever admitted starts here for the first time. Same single-statement split
    // as admitRun, so the stamp can't fail apart from the status flip.
    const first = await this.client
      .update(workflowRuns)
      .set({ ...restart, admittedAt: now })
      .where(and(restartable, isNull(workflowRuns.admittedAt)));
    if (changes(first) === 1) {
      await this.notifyStart(id);
      return 1;
    }
    const result = await this.client.update(workflowRuns).set(restart).where(restartable);
    return changes(result);
  }

  /**
   * The ONE place a run (re-)enters the admission queue. Always sets `queued`
   * and RE-STAMPS `enqueuedAt` — the enqueue clock the admission TTL sweep reads
   * against `maxQueueWaitMs` — so a freshly-queued run gets a full wait window
   * and no caller has to remember it (forgetting it was the #519 review bug).
   * It deliberately leaves `startedAt` alone: that is the run's real start, read
   * for durations and feedback attribution, and re-stamping it here corrupted
   * both (cliftonc #519 review). CAS-guarded on `fromStatus`, so it's a safe
   * no-op (0 rows) when the run already moved on. `dbc` lets a caller run it
   * inside its own transaction.
   *
   * `opts` fields left `undefined` keep the row's current value, so a plain
   * requeue preserves a wait or a priority already set; `admitRun` is what
   * resets them.
   */
  private async markQueued(
    id: string,
    fromStatus: "queued" | "running" | "paused",
    dbc: StateDbc = this.client,
    opts: QueueOpts = {},
  ): Promise<number> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    const { notBefore, priority, wake } = opts;
    const result = await dbc
      .update(workflowRuns)
      .set({
        status: "queued",
        enqueuedAt: now,
        updatedAt: now,
        ...(notBefore !== undefined ? { notBefore } : {}),
        ...(priority !== undefined ? { admitPriority: priority } : {}),
        ...(wake !== undefined ? { wakeSignal: wake.signal, wakeData: wake.data ?? null } : {}),
      })
      .where(and(eq(workflowRuns.id, id), eq(workflowRuns.status, fromStatus), ownedRunSql(this.t)));
    return changes(result);
  }

  /**
   * Refresh a QUEUED run's enqueue clock. Used by boot recovery: a run that was
   * `queued` when the harness died carries a stale `enqueued_at`, so the
   * admission TTL sweep would immediately expire it to `cancelled` instead of
   * admitting it. Returns rows changed.
   */
  async requeue(id: string): Promise<number> {
    return this.markQueued(id, "queued");
  }

  /**
   * Backpressure requeue: flip a RUNNING run back to `queued` and re-stamp its
   * enqueue clock. Used by the k8s backend when a pod-create is rejected by the
   * namespace `ResourceQuota` (spec/09-sandbox.md (Concurrency)) — the run isn't failed, it's waiting
   * for capacity, and the AdmissionController promotes it again as slots free.
   * Re-stamping `enqueued_at` (not `started_at`) gives it a fresh `maxQueueWaitMs`
   * window so the TTL sweep doesn't instantly expire a run that had been running
   * for a while, while the run's real start time is preserved.
   * CAS-guarded on `status = 'running'`; returns rows changed (0 = safe no-op,
   * e.g. the run already finished or was cancelled between phases).
   * `notBefore` holds it back until a usage-limit reset; admission clears it.
   */
  async requeueRunning(id: string, opts: { notBefore?: string } = {}): Promise<number> {
    return this.markQueued(id, "running", this.client, { notBefore: opts.notBefore ?? null });
  }

  /**
   * A durable run parking itself for capacity (`ctx.admit`, #435) — the
   * durable successor to {@link requeueRunning}. `running` → `queued`, with an
   * optional `notBefore` (a usage-limit reset, #497) admission will not admit
   * before, and a priority so the run resumes ahead of fresh work. CAS-guarded
   * on `running`; returns rows changed. `wake` is the signal admission
   * delivers when it re-admits the run (`admitSignal(runId, key)`).
   */
  async requeueForAdmit(
    id: string,
    opts: { notBefore?: string | null; priority?: number; wake?: RunWake } = {},
  ): Promise<number> {
    // The wake rides the same statement as the flip: a crash cannot leave the
    // run queued with nothing owed to it.
    return this.markQueued(id, "running", this.client, {
      notBefore: opts.notBefore,
      priority: opts.priority ?? ADMIT_PRIORITY.resume,
      wake: opts.wake,
    });
  }

  /**
   * Record the OpenWorkflow run backing a durable row, once admission has
   * created it (#435). Write-once: a row that already names a run keeps it,
   * so a retried admission cannot re-point the row. Returns rows changed.
   */
  async setDurableRunId(id: string, durableRunId: string, engineVersion: string): Promise<number> {
    const { workflowRuns } = this.t;
    return changes(
      await this.client
        .update(workflowRuns)
        .set({ durableRunId, engineVersion, updatedAt: new Date().toISOString() })
        .where(and(eq(workflowRuns.id, id), isNull(workflowRuns.durableRunId), ownedRunSql(this.t))),
    );
  }

  /**
   * Terminal runs of `engine` that finished before `before` and still point at
   * engine history (#435 retention, decision 19), oldest first. A terminal row
   * with no `durable_run_id` has none: never started, or already purged.
   */
  async listPurgeable(engine: string, before: string, limit = 100): Promise<WorkflowRun[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .select()
      .from(workflowRuns)
      .where(
        and(
          inArray(workflowRuns.status, ["succeeded", "failed", "cancelled"]),
          eq(workflowRuns.engine, engine),
          isNotNull(workflowRuns.durableRunId),
          lt(workflowRuns.finishedAt, before),
          ownedRunSql(this.t),
        ),
      )
      .orderBy(asc(workflowRuns.finishedAt))
      .limit(limit);
    return rows.map((r) => this.deserialize(r));
  }

  /**
   * Record that a terminal run's engine history is gone (retention): clears
   * `durable_run_id`, so `listPurgeable` never returns it again. Refuses a
   * live run. Returns rows changed.
   */
  async markDurablePurged(id: string): Promise<number> {
    const { workflowRuns } = this.t;
    return changes(
      await this.client
        .update(workflowRuns)
        .set({ durableRunId: null, updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(workflowRuns.id, id),
            inArray(workflowRuns.status, ["succeeded", "failed", "cancelled"]),
            ownedRunSql(this.t),
          ),
        ),
    );
  }

  /**
   * Owe a durable run a signal (#435). Normally set by the resolve-and-requeue
   * ops in the same transaction as the decision; this is the standalone form.
   * Returns rows changed.
   */
  async setWake(id: string, wake: RunWake): Promise<number> {
    const { workflowRuns } = this.t;
    return changes(
      await this.client
        .update(workflowRuns)
        .set({ wakeSignal: wake.signal, wakeData: wake.data ?? null, updatedAt: new Date().toISOString() })
        .where(and(eq(workflowRuns.id, id), ownedRunSql(this.t))),
    );
  }

  /**
   * Clear a delivered wake. CAS on the signal name, so clearing a delivery
   * that raced a NEWER wake (a second gate's decision) leaves the newer one in
   * place. Returns rows changed.
   */
  async clearWake(id: string, signal: string): Promise<number> {
    const { workflowRuns } = this.t;
    return changes(
      await this.client
        .update(workflowRuns)
        .set({ wakeSignal: null, wakeData: null, updatedAt: new Date().toISOString() })
        .where(and(eq(workflowRuns.id, id), eq(workflowRuns.wakeSignal, signal), ownedRunSql(this.t))),
    );
  }

  /**
   * Running rows still owed a wake: admission promoted them but the delivery
   * did not land (a crash between the two). The reconciler re-sends these.
   */
  async listRunningWithWake(): Promise<WorkflowRun[]> {
    const { workflowRuns } = this.t;
    const rows = await this.client
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.status, "running"), isNotNull(workflowRuns.wakeSignal), ownedRunSql(this.t)))
      .orderBy(asc(workflowRuns.updatedAt), asc(workflowRuns.id));
    return rows.map((r) => this.deserialize(r));
  }

  /**
   * Increment the restart counter and return the new value. Used by
   * `resumeOrphanedWorkflows` to enforce a retry budget so a run that
   * crashes the host (agent OOM, etc.) eventually self-terminates instead
   * of being re-dispatched on every boot.
   */
  async incrementRestartCount(id: string): Promise<number> {
    const { workflowRuns } = this.t;
    const now = new Date().toISOString();
    // RETURNING collapses the old update-then-select pair into one statement —
    // and one round trip — while keeping the read of the value this call wrote.
    const [row] = await this.client
      .update(workflowRuns)
      .set({
        restartCount: sql`COALESCE(${workflowRuns.restartCount}, 0) + 1`,
        updatedAt: now,
      })
      .where(eq(workflowRuns.id, id))
      .returning({ restartCount: workflowRuns.restartCount });
    return row?.restartCount ?? 0;
  }

  /**
   * Throw {@link ForeignEngineRunError} when another engine owns `runId`, so an
   * atomic gate op rolls back before it records a decision this build would
   * then fail to act on. A missing run is left to the caller's own handling.
   */
  private async assertOwned(runId: string, dbc: StateDbc): Promise<void> {
    const run = await this.getRun(runId, dbc);
    if (run && !isOwnedRun(run)) throw new ForeignEngineRunError(runId, run.engine!);
  }

  private deserialize(row: RunRowLike): WorkflowRun {
    // Builder rows are camelCase, the json-mode columns arrive as real objects
    // and arrays, and `nullsToUndefined` turns the nullable columns into the
    // absent optionals `WorkflowRun` declares.
    const r = nullsToUndefined(row);
    // The compatibility shim for the (owner, BARE repo) invariant (issue #279).
    // The backfill converges stored rows and `createRun` keeps new ones honest,
    // so this only ever fires for a row written by an older process before the
    // migration ran — but it fires at the ONE boundary every consumer crosses,
    // which is what lets `admission.ts` and `feedback-poll.ts` hand
    // `(run.owner, run.repo)` straight to Octokit with no split of their own.
    const ref = normalizeRepoRef(r.owner, r.repo);
    return {
      ...r,
      owner: ref.owner,
      repo: ref.repo,
      status: r.status as WorkflowRun["status"],
      triggerActorType: r.triggerActorType as TriggerActorType | undefined,
      restartCount: r.restartCount ?? 0,
      admitPriority: r.admitPriority ?? 0,
      // `totalCostUsd` / `totalTokens` / `totalCpuSeconds` are present only on
      // `list()` rows (the executions JOIN) and absent everywhere else — the
      // spread carries them.
    };
  }

  // ── Named atomic lifecycle operations ──────────────────────────
  //
  // Each wraps ONE transaction, taken through the connection-scoped
  // {@link OpSerializer} so two of them (or one of TeamStore's) cannot
  // interleave on the shared client. The long-running re-dispatch
  // (`dispatchWorkflow`) stays OUT of these — the caller dispatches after the
  // op returns.

  /**
   * Resolve a socratic reply gate and resume the run, atomically: the reply
   * gate flips `pending → approved` (recording the reply text), the caller's
   * scratch patch merges in, and the run goes back to `running` — all in one
   * transaction. A throw anywhere rolls the whole thing back, so the run can
   * never be left `running` with its gate unresolved or its reply lost (the
   * hazard issue #97 calls out).
   *
   * The reply-gate resolve is guarded by `kind = 'reply' AND status = 'pending'`
   * (see {@link ApprovalStore.resolveReplyGate}); if it changes zero rows —
   * because a racing reply already resolved the gate — this throws and the
   * transaction aborts, which is the double-reply concurrency guard.
   *
   * The caller (`index.ts`) computes the explore-domain `scratch.socratic.qa`
   * patch and passes it in; the generic store stays ignorant of that shape.
   */
  /**
   * Pause a run for an approval gate, atomically: create the pending approval,
   * optionally merge a scratch patch (loops persist their iteration state
   * here), append the `waiting_approval` phase marker, and flip the run to
   * `paused` — all in one transaction. Covers the standard post-phase gate,
   * the reviewer-loop gate, and the interactive generic-loop gate.
   *
   * The marker is appended BEFORE the approval insert so that an insert
   * failure provably rolls back the phase-history write (the injected
   * ApprovalStore participates in the same transaction); ordering is invisible
   * outside the transaction.
   */
  async pauseForApproval(
    runId: string,
    approval: Parameters<ApprovalStore["create"]>[0],
    marker: PhaseMarker,
    scratchPatch?: Record<string, unknown>,
  ): Promise<void> {
    await this.serialize(() =>
      this.client.transaction(async (tx) => {
        await this.appendPhase(
          runId,
          marker.phase,
          {
            phase: marker.phase,
            timestamp: new Date().toISOString(),
            success: true,
            summary: marker.summary,
          },
          tx,
        );
        if (scratchPatch) await this.mergeScratch(runId, scratchPatch, tx);
        await this.approvals.create(approval, tx);
        await this.setPaused(runId, tx);
      }),
    );
    await this.notifyApproval(runId, { ...approval, status: "pending", kind: approval.kind ?? "approve" });
  }

  /**
   * Approve a gate and resume its run, atomically. Reads the approval to find
   * its run, records the `approved` response, and flips the run back to
   * `running` in one transaction; returns the run so the caller can dispatch.
   * Used by the GitHub/Slack path (`index.ts`), which validates the dispatch
   * target BEFORE calling this so the flip to `running` is always followed by a
   * dispatch. The dashboard path does NOT use this — it can't prove a dispatch
   * will follow before responding, so it records the approval and lets
   * `resumeWorkflow` flip the run only as part of an actual dispatch.
   */
  async resolveGateAndResume(
    approvalId: string,
    responder: string,
  ): Promise<WorkflowRun | null> {
    return this.serialize(() =>
      this.client.transaction(async (tx) => {
        const approval = await this.approvals.getById(approvalId, tx);
        if (!approval) throw new Error(`approval ${approvalId} not found`);
        await this.assertOwned(approval.workflowRunId, tx);
        // Lose the compare-and-set to any other responder FIRST (a second
        // approve, or a reject that won the race) — that path still throws.
        const changed = await this.approvals.respond(approvalId, "approved", responder, undefined, tx);
        if (changed !== 1) {
          throw new ApprovalNotPendingError(approvalId);
        }
        // Won the CAS, so the approval WAS pending — enqueue the run for the
        // admission controller to promote (it owns the cap and does the resume).
        // Returns null for a run cancelled while the approval sat pending.
        if (!(await this.enqueuePausedLocked(approval.workflowRunId, tx))) return null;
        return this.getRun(approval.workflowRunId, tx);
      }),
    );
  }

  /**
   * Move a PAUSED run into the admission queue (via {@link markQueued}, in `tx`).
   * Returns false when the run is NOT paused — cancelled/ended while the approval
   * sat pending — so the caller reports it inactive instead of reviving it
   * (`cancelRun` leaves the approval pending; issue #518 review). The cap and the
   * actual resume stay with the admission controller (serialized, so an approval
   * can't overrun `maxWorkflows` — issue #519 review).
   */
  private async enqueuePausedLocked(runId: string, tx: StateDbc): Promise<boolean> {
    return (await this.markQueued(runId, "paused", tx)) === 1;
  }

  /**
   * The dashboard variant: the approval is already recorded (the route responds
   * before this), so just enqueue the paused run for admission. Returns whether
   * it was enqueued (false = no longer paused). See {@link enqueuePausedLocked}.
   */
  async enqueuePausedRun(runId: string): Promise<boolean> {
    return this.serialize(() =>
      this.client.transaction((tx) => this.enqueuePausedLocked(runId, tx)),
    );
  }

  /**
   * Reject a gate and fail its run, atomically: record the `rejected` response
   * (with reason) and flip the run to `failed` in one transaction. Returns the
   * run (or null if the approval's run was already gone).
   */
  async resolveGateAndFail(
    approvalId: string,
    responder: string,
    reason?: string,
  ): Promise<WorkflowRun | null> {
    return this.serialize(() =>
      this.client.transaction(async (tx) => {
        const approval = await this.approvals.getById(approvalId, tx);
        if (!approval) throw new Error(`approval ${approvalId} not found`);
        await this.assertOwned(approval.workflowRunId, tx);
        const changed = await this.approvals.respond(approvalId, "rejected", responder, reason, tx);
        if (changed !== 1) {
          throw new ApprovalNotPendingError(approvalId);
        }
        await this.flipFinished(
          approval.workflowRunId,
          "failed",
          `Rejected: ${reason || "no reason given"}`,
          tx,
        );
        return this.getRun(approval.workflowRunId, tx);
      }),
    );
  }

  async resolveReplyGateAndResume(
    runId: string,
    approvalId: string,
    replyText: string,
    responder: string,
    scratchPatch: Record<string, unknown>,
  ): Promise<WorkflowRun | null> {
    return this.serialize(() =>
      this.client.transaction(async (tx) => {
        await this.assertOwned(runId, tx);
        const changed = await this.approvals.resolveReplyGate(approvalId, replyText, responder, tx);
        if (changed !== 1) {
          throw new ApprovalNotPendingError(approvalId, "reply gate");
        }
        await this.mergeScratch(runId, scratchPatch, tx);
        await this.setRunning(runId, tx);
        return this.getRun(runId, tx);
      }),
    );
  }

  /**
   * The durable decision path (#435): record an approval decision — approve
   * OR reject, since a durable workflow decides what a rejection means — and,
   * if the run is parked (`paused`), re-queue it with priority and the wake
   * that carries the decision to it, all in one transaction. Admission then
   * promotes the row and delivers the wake.
   *
   * A run that is not `paused` keeps its status and gets no wake: a `running`
   * one has not parked yet and reads the decision in its own check-before-park
   * step; a terminal one is over, and the decision is recorded and goes
   * nowhere. `requeued` tells the caller which happened. Throws
   * {@link ApprovalNotPendingError} when another responder won.
   */
  async resolveGateAndRequeue(
    approvalId: string,
    decision: "approved" | "rejected",
    responder: string,
    opts: { wake: RunWake; reason?: string; priority?: number },
  ): Promise<{ run: WorkflowRun | null; requeued: boolean }> {
    return this.serialize(() =>
      this.client.transaction(async (tx) => {
        const approval = await this.approvals.getById(approvalId, tx);
        if (!approval) throw new Error(`approval ${approvalId} not found`);
        await this.assertOwned(approval.workflowRunId, tx);
        const changed = await this.approvals.respond(approvalId, decision, responder, opts.reason, tx);
        if (changed !== 1) throw new ApprovalNotPendingError(approvalId);
        const requeued = await this.requeueParkedLocked(approval.workflowRunId, opts, tx);
        return { run: await this.getRun(approval.workflowRunId, tx), requeued };
      }),
    );
  }

  /**
   * {@link resolveGateAndRequeue} for a reply gate: record the reply and
   * re-queue the parked run with the wake that carries it. No scratch patch —
   * a durable run receives the reply as the signal's payload.
   */
  async resolveReplyGateAndRequeue(
    runId: string,
    approvalId: string,
    replyText: string,
    responder: string,
    opts: { wake: RunWake; priority?: number },
  ): Promise<{ run: WorkflowRun | null; requeued: boolean }> {
    return this.serialize(() =>
      this.client.transaction(async (tx) => {
        await this.assertOwned(runId, tx);
        const changed = await this.approvals.resolveReplyGate(approvalId, replyText, responder, tx);
        if (changed !== 1) throw new ApprovalNotPendingError(approvalId, "reply gate");
        const requeued = await this.requeueParkedLocked(runId, opts, tx);
        return { run: await this.getRun(runId, tx), requeued };
      }),
    );
  }

  /** `paused` → `queued` with priority and a wake, in `tx`. False = the run was not paused. */
  private async requeueParkedLocked(
    runId: string,
    opts: { wake: RunWake; priority?: number },
    tx: StateDbc,
  ): Promise<boolean> {
    const queued = await this.markQueued(runId, "paused", tx, {
      priority: opts.priority ?? ADMIT_PRIORITY.resume,
      wake: opts.wake,
    });
    return queued === 1;
  }
}
