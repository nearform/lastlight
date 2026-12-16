import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  PhaseRef,
  buildPhasePrompt,
  isSoftOutcome,
  isTerminated,
  phaseConfigFor,
  renderTemplate,
  resolveTemplatedNumber,
  UNTIL_BASH_TIMEOUT_KEY,
  runLedgeredPhase,
  validateShellCommand,
  OPENINFERENCE_CHAIN,
  OPENINFERENCE_SPAN_KIND,
  parseBranchManifest,
  resolveDynamicBranches,
} from "lastlight-workflow-engine";
import type {
  AssetLoader,
  DagNode,
  ExecutionResult,
  ExecutorConfig,
  FanoutBranch,
  GitSandboxAccess,
  LedgerDeps,
  PhaseDefinition,
  PhaseOutcome,
  PhaseReporter,
  PhaseResolver,
  PhaseResult,
  PhaseTypeHandler,
  TemplateContext,
  WorkflowStateStore,
} from "lastlight-workflow-engine";
import { withAgentSession } from "../../engine/agent-executor.js";
import type { SandboxSession } from "../../engine/executors/orchestrator.js";
import type { SandboxBackend } from "../../config/config.js";
import type { SandboxFactory } from "../../sandbox/sandbox.js";
import { RESOURCE_USAGE_STOP_REASON, type ResourceUsage } from "../../sandbox/resource-usage.js";
import { safeSpanAttributes, withSpan } from "../../telemetry/index.js";
import { OI, SpanKind, splitProviderModel } from "../../telemetry/openinference.js";
import { logger } from "../../logging/logger.js";
import { HOST_READABLE_WORKSPACE } from "./host-repo-dir.js";

const log = logger("fanout");

/**
 * How many agent sessions a backend may have in flight against ONE provisioned
 * workspace.
 *
 * This is the safety valve, and the asymmetry in it is the whole point.
 *
 *  - **`none`** runs agentic-pi in the harness process. `InProcessSandbox.runAgent`
 *    holds no per-call mutable state — every per-run value (`githubAuthEnv`,
 *    `authFile`, `sandboxEnv`, `cwd`, `allowedHttpHosts`) travels as an explicit
 *    argument, and issue #215 made that true *precisely because* concurrent
 *    in-process runs share `process.env`. So N concurrent turns are safe, and
 *    this is the backend the eval harness uses. Its ceiling is 16, the widest
 *    fan-out (`site-review`'s `branches_from.max`, top 8 paired): the branches are model
 *    calls plus light probes — installs and the suite are blocked — so a lower
 *    cap only queues them behind the slowest investigator.
 *  - **`docker`** is N `docker exec`s into the one container the phase already
 *    provisioned. It stays at 6: it is the production backend, and each exec'd
 *    agent is memory inside a capped container.
 *  - **`gondolin`** boots a QEMU micro-VM per agent session, inside the harness
 *    process. That is WP5's D7 exactly, and the nearform host has no swap, a
 *    hard agent memory cap, and has wedged under memory pressure before.
 *  - **`smol` / `kubernetes`** are simply unverified for concurrent turns.
 *
 * The last three clamp to 1, which runs the branches sequentially — byte-identical
 * to the chained phases this replaced. That costs nothing today: the review
 * evidence pipeline cannot run in production at all until `lastlight-facts` is
 * in the sandbox image (WP2), and until then the only thing that fans out is the
 * eval harness on `none`.
 */
export const BACKEND_MAX_CONCURRENT: Record<SandboxBackend, number> = {
  none: 16,
  docker: 6,
  gondolin: 1,
  smol: 1,
  kubernetes: 1,
};

/**
 * A branch that died on a provider error — the agent loop caught a failed
 * model call (`error_agent`: a 404/5xx/rate-limit from the endpoint), not a
 * crash or a kill. With ten or sixteen concurrent sessions per PR these are
 * the common branch failure (2026-09-29: three OpenCode Zen "404 status code
 * (no body)" in one second, four turns into their sessions), and a second
 * attempt is cheap next to a lost site.
 */
export function isProviderError(r: { success: boolean; stopReason?: string; error?: string }): boolean {
  return !r.success && r.stopReason === "error_agent" && !isTerminated(r.error);
}

/** Absent `on_branch_soft_failure` ⇒ no retry, and one soft branch never fails the phase. */
const DEFAULT_BRANCH_SOFT_POLICY = { retries: 0, then: "complete" as const };

/**
 * The heading the appended {@link FanoutBranch.context_file} is filed under. A
 * constant rather than a literal at the call site because two tests and one
 * prompt-authoring convention all name it.
 */
export const BRANCH_CONTEXT_HEADING = "## Attached: the file this pass was seeded with";

// `HOST_READABLE_WORKSPACE` lives in `host-repo-dir.ts` — config load reads it
// too, to refuse `surveyEngine: units` on a backend with no host checkout.

/**
 * What a branch is told when the harness cannot read its workspace at all.
 *
 * The path goes back in the prompt, because on that backend it is the only
 * channel there is — but it goes in with the trap named. 27 of 133 measured
 * reads went to the workspace root; the model has no way to know that is wrong
 * unless it is told, and a bare path in a fenced block is what it was told
 * before.
 */
function branchContextPointer(relPath: string): string {
  return [
    BRANCH_CONTEXT_HEADING,
    "",
    `This backend's workspace is not readable from the harness, so the file could not be`,
    "attached. Open it yourself, **relative to your working directory**:",
    "",
    "```",
    relPath,
    "```",
    "",
    "Read it RELATIVE, exactly as written. Do not build an absolute path from the",
    "directory your skills came from — the skill bundle is a sibling of your working",
    "directory, one level up, and joining this path onto it resolves to a file that does",
    "not exist. If the read fails, that is a path error and not a clean family: say so,",
    "and do not report an absence you were never in a position to observe.",
    "",
  ].join("\n");
}

/**
 * Read a branch's `context_file` and return the text to APPEND to its prompt.
 *
 * **Why the harness reads it instead of the model.** See
 * `FanoutBranchSchema.context_file` for the measurement. In one sentence: the
 * model is handed absolute skill paths rooted at the workspace ROOT and a
 * relative artifact path rooted at the CHECKOUT, and on ~22% of branches it
 * resolved the second against the first and got ENOENT. Neither path is wrong;
 * having two bases is. Reading it here collapses them to one — the same
 * `hostAgentCwd` a `type: bash` phase's shell ran in, so the phase that WROTE
 * the file and the branch that CONSUMES it cannot disagree about where it is.
 *
 * **Two outcomes, and they are never confused.** Bytes, or a loud notice naming
 * the path and saying in words that nothing was read. `null` (nobody looked)
 * must never render as `[]` (looked, found none) — that is this package's
 * founding invariant, and a branch that silently falls back to free-styling off
 * the diff is precisely that invariant broken.
 */
function branchContextSection(
  hostAgentCwd: string,
  relPath: string,
): { text: string; ok: boolean; reason?: string } {
  // Workspace-relative only. An absolute path or a `..` escape would resolve
  // against something the workflow author did not name, which is the failure
  // this key exists to remove rather than relocate.
  const unsafe = isAbsolute(relPath) || relPath.split(/[\\/]/).includes("..");
  const abs = unsafe ? "" : join(hostAgentCwd, relPath);

  let body: string | undefined;
  let reason: string | undefined;
  if (unsafe) {
    reason = `\`${relPath}\` is not a workspace-relative path`;
  } else {
    try {
      body = readFileSync(abs, "utf8");
    } catch (err: unknown) {
      reason = err instanceof Error ? err.message : String(err);
    }
  }

  if (body !== undefined && body.trim().length > 0) {
    return {
      ok: true,
      text: [
        BRANCH_CONTEXT_HEADING,
        "",
        `The contents of \`${relPath}\` are reproduced below **verbatim**. It has`,
        "already been read for you — do not open it, and do not construct a path to it.",
        "",
        body.trimEnd(),
        "",
      ].join("\n"),
    };
  }

  // The empty-file case is folded in with the unreadable one on purpose: a
  // zero-byte artifact is not a measurement either, and the seeder never writes
  // one (`renderFamilyBlock` always emits a block, including a NOT MEASURED one).
  return {
    ok: false,
    reason: reason ?? "the file was empty",
    text: [
      BRANCH_CONTEXT_HEADING,
      "",
      `**NOT AVAILABLE.** \`${relPath}\` could not be read by the harness` +
        (reason ? ` (${reason})` : "") +
        ".",
      "",
      "This is a HARNESS failure, not a finding. The deterministic layer is supposed to",
      "write this file before this pass runs, and it always writes one — including when it",
      "has nothing to say, in which case the file says so in those words. So its absence",
      "means the seeding step did not run or did not survive, NOT that there is nothing to",
      "check on this axis.",
      "",
      "Record that fact FIRST, as the first line of your output file:",
      "",
      '  {"status": "NOT_SEEDED", "claim": "the obligations file was not delivered to this pass"}',
      "",
      "`NOT_SEEDED` and `NOT_MEASURED` are DIFFERENT facts and must not be swapped: the",
      "second says the deterministic layer looked and could not measure this axis, the first",
      "says its answer never reached you. Then work the diff for this family's question",
      "directly, and say in your summary that you did so unseeded. Nothing downstream may",
      "read this pass as evidence that this family is clean.",
      "",
    ].join("\n"),
  };
}

/**
 * The text a branch's `context_file` appends to its prompt, for a caller
 * outside this handler (the durable `site-review` fan-out): the file's bytes
 * read from `hostAgentCwd`, or the loud NOT AVAILABLE notice, or, with no
 * host-readable workspace (`hostAgentCwd` undefined), the pointer that names
 * the relative path. Logged exactly as {@link FanoutHandler} logs it.
 */
export function branchContextAppendix(
  hostAgentCwd: string | undefined,
  relPath: string,
  where: { phase: string; branch: string },
): string {
  if (hostAgentCwd === undefined) {
    log.info("backend has no host-readable workspace — the branch is given the path instead", { ...where, path: relPath });
    return branchContextPointer(relPath);
  }
  const section = branchContextSection(hostAgentCwd, relPath);
  if (section.ok) log.debug("attached a fan-out branch's context file", { ...where, path: relPath });
  else {
    log.warn("fan-out branch context file could not be read — the pass runs UNSEEDED", {
      ...where,
      path: relPath,
      hostAgentCwd,
      reason: section.reason,
    });
  }
  return section.text;
}

/** A `branches_from:` manifest that could not be read or resolved. */
class BranchManifestError extends Error {}

/** Run-scoped data the `fanout` handler needs. */
export interface FanoutRunScope {
  workflowName: string;
  ctx: TemplateContext;
  config: ExecutorConfig;
  /** Single workspace shared by every phase + branch of the run. */
  taskId: string;
  triggerId: string;
  githubAccess: GitSandboxAccess;
  backend: SandboxBackend;
  assets: AssetLoader;
  resolver: PhaseResolver;
  store?: WorkflowStateStore;
  workflowId?: string;
  ledger: Omit<LedgerDeps, "store">;
  /**
   * The two quota hooks `runner.ts` wraps its `AgentPort` in. A fan-out branch
   * bypasses that port (it drives an already-provisioned sandbox directly), so
   * without these a k8s ResourceQuota rejection inside a branch would fail the
   * run red instead of requeueing it as backpressure.
   */
  observeResult: (r: ExecutionResult) => ExecutionResult;
  observeError: (err: unknown) => never;
  /** Test seam — substitute a FakeSandbox. Defaults to the real factory. */
  sandboxFactory?: SandboxFactory;
}

/** What one branch produced, in declaration order. */
interface BranchOutcome {
  branch: FanoutBranch;
  label: string;
  result: ExecutionResult;
  /** A dedup hit on resume — the work was already done, don't re-report it. */
  deduped: boolean;
  /** The prompt the branch ran with — the head a gate re-run is built on. */
  prompt?: string;
  /** The last `until_bash` verdict. Absent when the branch declares no gate. */
  gate?: GateVerdict;
}

/** What one `until_bash` run said. */
interface GateVerdict {
  met: boolean;
  /** False when the command could not run at all (validation, sandbox error). */
  ran: boolean;
  timedOut: boolean;
  /** stdout + stderr — for a `discharge` gate, the list of what is outstanding. */
  output: string;
}

/**
 * The most gate output a re-run prompt carries. `discharge` already bounds its
 * own listing; this only stops an arbitrary gate from flooding the prompt.
 */
const MAX_GATE_OUTPUT_CHARS = 8000;

/**
 * The section appended to a branch's prompt when its gate did not close.
 *
 * Appended LAST, after the branch's own prompt and context file, so the six
 * branches keep sharing one cached prefix (§D4) and the re-run shares the first
 * attempt's prefix too.
 *
 * The instruction is to EDIT, not only append: a row flagged for a missing
 * `evidence` record stays flagged however many corrected copies follow it. That
 * is safe at this stage — hypothesis ids are assigned by position at ingest,
 * after the survey, and nothing has cited one yet.
 */
export function gateRetrySection(command: string, output: string): string {
  const trimmed = output.trim();
  const shown =
    trimmed.length > MAX_GATE_OUTPUT_CHARS
      ? `${trimmed.slice(0, MAX_GATE_OUTPUT_CHARS)}\n… (truncated)`
      : trimmed || "(the check printed nothing — it exited non-zero)";
  return [
    "## Your exit check did not pass — second and final attempt",
    "",
    "You already ran this pass once, in this workspace, and your output files are still there. The check below then ran and did NOT pass. Fix exactly what its output names, and nothing else:",
    "",
    "- Rows you already wrote stay. Fix a flagged row IN PLACE (for example, add its missing `evidence` record) rather than appending a corrected copy; add new rows only for what is unanswered.",
    "- Do not redo work the check did not flag.",
    "- Run the check yourself before you stop — it must exit 0.",
    "",
    "The check:",
    "",
    "```bash",
    command,
    "```",
    "",
    "What it printed:",
    "",
    "```",
    shown,
    "```",
  ].join("\n");
}

/**
 * A branch the fan-out never started because the run was cancelled first.
 * `deduped`, so no gate runs on it and it is never re-run.
 */
function cancelledOutcome(phase: PhaseDefinition, branch: FanoutBranch): BranchOutcome {
  return {
    branch,
    label: PhaseRef.branch(phase.name, branch.name).format(),
    deduped: true,
    result: { success: false, error: "run cancelled before this branch started", output: "", turns: 0, durationMs: 0 },
  };
}

/**
 * Does this branch get an `on_branch_gate_failure` re-run?
 *
 * Only when its gate RAN and said no. A timed-out gate says nothing about the
 * work; a gate that could not run is an infrastructure fault a re-run cannot
 * fix; a HARD branch failure is never retried (`isSoftOutcome`'s split, the
 * same rule the soft retry follows); a deduped branch is not ours to redo.
 */
function gateRetryWanted(o: BranchOutcome): boolean {
  if (o.deduped || !o.gate || o.prompt === undefined) return false;
  if (o.gate.met || !o.gate.ran || o.gate.timedOut) return false;
  return o.result.success || isSoftOutcome(o.result);
}

/**
 * Bounded, order-preserving concurrent map. Results land at their input index
 * however the pool interleaves, so `branches[i]` always pairs with `out[i]` —
 * a fan-out that reported its families in completion order would make two runs
 * of the same case diff against each other for no reason.
 */
async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/**
 * The `type: fanout` phase — N agent sessions run CONCURRENTLY inside ONE
 * provisioned workspace, as a single DAG node.
 *
 * **Why this exists rather than parallel phases.** Real DAG concurrency is
 * parked (`docs/plans/deterministic-pr-levers.md` §WP5) behind
 * four hard blockers and seven design changes, and that document says why in one
 * sentence: *"Every hard blocker below — B1, D1, D2, D7 — exists because each
 * phase provisions its own sandbox against a shared workspace. A fan-out inside
 * one agent has none of them."* One node means one workspace (B1), one
 * `current_phase` (B4), one terminal transition (D5), one provisioning pass so
 * no `ensureBaseAvailable` git-lock contention (D1/D2), one artifact
 * stage/harvest (D3), and one `outputs` writer (D4). B2 — a sibling's success
 * overwriting a `paused` run and orphaning its approval row, the item that doc
 * calls the worst in the list — is refused at the schema instead: a fanout phase
 * may not declare an approval gate.
 *
 * **What it gives up, and buys back.** A DAG node per branch is genuinely lost:
 * six survey families are one node now, retried as one. What is NOT lost is the
 * per-branch `executions` row — each branch goes through the same
 * {@link runLedgeredPhase} every other phase does, keyed
 * `<phase>_branch_<name>`, so resume, dedup, cost attribution and the
 * dashboard's longest-prefix grouping all keep working. WP5
 * (`docs/plans/deterministic-pr-levers.md` §"Parked: parallel phases (WP5)")
 * listed exactly those as the price of an in-agent fan-out; the ledger key is
 * how it goes unpaid.
 */
export class FanoutHandler implements PhaseTypeHandler {
  constructor(
    private readonly run: FanoutRunScope,
    private readonly reporter: PhaseReporter,
  ) {}

  async execute(
    phase: PhaseDefinition,
    _node: DagNode,
    outputs: Readonly<Record<string, unknown>>,
  ): Promise<PhaseOutcome> {
    const phaseName = phase.name;
    await this.reporter.onStart(phaseName);
    await this.reporter.step(phaseName, "running", phase.messages?.on_start);

    const policy = phase.on_branch_soft_failure ?? DEFAULT_BRANCH_SOFT_POLICY;

    let outcomes: BranchOutcome[];
    const sessionStartedAt = Date.now();
    try {
      outcomes = await withAgentSession(
        this.phaseConfig(phase),
        {
          taskId: this.run.taskId,
          githubAccess: this.run.githubAccess,
          sandboxFactory: this.run.sandboxFactory,
        },
        async (session) => {
          try {
            // A dynamic fan-out learns its branches only now: the manifest is
            // in the workspace, which exists only once the session provisioned.
            const branches = phase.branches_from ? await this.resolveManifest(session, phase) : (phase.branches ?? []);
            const concurrency = this.resolveConcurrency(phase, branches.length);
            const settled = phase.skip_satisfied_branches ? await this.preGate(session, phase, branches) : new Map<FanoutBranch, BranchOutcome>();
            // The scheduler only sees a cancel between phases, and this whole
            // fan-out is one phase. So it looks for itself before EACH piece of
            // work it has not started — every pre-gate, branch, gate and gate
            // re-run: a superseded review's sandbox is already killed, and
            // anything launched into it fails at once.
            const ran = await mapPool(branches, concurrency, async (branch) => {
              const done = settled.get(branch);
              if (done) return done;
              if (await this.runCancelled()) return cancelledOutcome(phase, branch);
              return this.runBranch(session, phase, branch, outputs, policy);
            });
            await this.runGates(session, phase, ran);
            // `on_branch_gate_failure`: one directed re-run per branch whose gate
            // ran and said no, concurrently like the first round, then those
            // branches' gates again. Nothing else is re-run.
            if ((phase.on_branch_gate_failure?.retries ?? 0) > 0) {
              const failing = ran.filter((o) => gateRetryWanted(o));
              if (failing.length > 0) {
                await mapPool(failing, concurrency, async (o) => {
                  if (!(await this.runCancelled())) await this.rerunForGate(session, phase, o);
                });
                await this.runGates(session, phase, failing);
              }
            }
            return ran;
          } finally {
            // In a `finally`, and inside the callback: the session disposes the
            // sandbox on return, and a fan-out that throws after its branches
            // ran burned the CPU all the same — that reading is the one a
            // sizing exercise most needs. Neither call below throws.
            await this.recordSandboxUsage(phase, sessionStartedAt, await session.usage());
          }
        },
      );
    } catch (err: unknown) {
      // A manifest that cannot be read or resolved fails THIS phase, loudly,
      // rather than the run: it is the producer phase's bug, and the rest of
      // the DAG (`trigger_rule: all_done` consumers) still has work to do.
      if (err instanceof BranchManifestError) return this.failPhase(phase, err.message);
      // A provisioning failure, or a mint that could not happen. One error for
      // the whole fan-out, because there was one workspace to fail.
      this.run.observeError(err);
    }

    return this.report(phase, outcomes, policy);
  }

  /**
   * Read `branches_from.file` host-side (the same base `context_file` uses)
   * and resolve it through `phase.branch`, then record the plan in
   * `scratch.fanout[<phase>]` BEFORE any branch starts — the dashboard draws
   * pending chips from it, and it is the audit record of what a resumed run
   * re-resolved against. Throws {@link BranchManifestError}.
   */
  private async resolveManifest(session: SandboxSession, phase: PhaseDefinition): Promise<FanoutBranch[]> {
    const from = phase.branches_from!;
    if (!HOST_READABLE_WORKSPACE[this.run.backend]) {
      throw new BranchManifestError(`${phase.name}: \`branches_from\` needs a host-readable workspace; backend \`${this.run.backend}\` is not`);
    }
    let resolved: ReturnType<typeof resolveDynamicBranches>;
    try {
      // The schema already refused absolute and `..` paths.
      const raw = readFileSync(join(session.hostAgentCwd, from.file), "utf8");
      resolved = resolveDynamicBranches(phase, parseBranchManifest(raw), this.run.ctx);
    } catch (err: unknown) {
      throw new BranchManifestError(`${phase.name}: branches_from \`${from.file}\`: ${err instanceof Error ? err.message : String(err)}`);
    }
    const { branches, truncated } = resolved;
    if (truncated > 0) {
      log.warn("dynamic fan-out manifest exceeds max; extra items dropped", {
        phase: phase.name,
        max: from.max,
        truncated,
      });
    }
    log.info("resolved dynamic fan-out", { phase: phase.name, branches: branches.length, truncated });
    const { store, workflowId } = this.run;
    if (store && workflowId) {
      const planned = branches.map((b) => ({
        name: b.name,
        model: this.resolveModelVariant(b.model ?? phase.model, undefined, PhaseRef.branch(phase.name, b.name).format(), phase.name).model ?? null,
      }));
      // `mergeScratch` is shallow, so merge the sibling phases' plans by hand.
      // Safe without a lock: the scheduler runs one node at a time.
      const prev = ((await store.runs.getRun(workflowId))?.scratch?.fanout ?? {}) as Record<string, unknown>;
      await store.runs.mergeScratch(workflowId, {
        fanout: { ...prev, [phase.name]: { dynamic: true, planned, truncated } },
      });
    }
    return branches;
  }

  /** Fail the fan-out as a whole, with no branch rows. */
  private async failPhase(phase: PhaseDefinition, error: string): Promise<PhaseOutcome> {
    log.error("fan-out failed before any branch ran", { phase: phase.name, error });
    const result: PhaseResult = { phase: phase.name, success: false, output: "", error };
    await this.reporter.onEnd(phase.name, result);
    await this.reporter.step(phase.name, "failed", phase.messages?.on_failure);
    return { results: [result], status: "failed", outputVars: {} };
  }

  /** Has the run been cancelled (an admin cancel, or a superseding review)? */
  private async runCancelled(): Promise<boolean> {
    const { store, workflowId } = this.run;
    if (!store || !workflowId) return false;
    return (await store.runs.getRun(workflowId))?.status === "cancelled";
  }

  // ── Branches ───────────────────────────────────────────────────────────────

  /**
   * Run one branch, with the one-shot soft retry `on_branch_soft_failure`
   * describes. A HARD failure (terminated / fatal / tool error / non-zero exit)
   * is not retried by that policy — that is `isSoftOutcome`'s split, shared
   * with the reviewer and generic loops so all three stay in lockstep. The one
   * exception is a provider error ({@link isProviderError}): it gets one retry
   * of its own, whatever the soft policy says.
   */
  private async runBranch(
    session: SandboxSession,
    phase: PhaseDefinition,
    branch: FanoutBranch,
    outputs: Readonly<Record<string, unknown>>,
    policy: { retries: number; then: "fail" | "complete" },
  ): Promise<BranchOutcome> {
    const label = PhaseRef.branch(phase.name, branch.name).format();

    // A branch opens and closes its OWN phase window, exactly as
    // `PhaseExecutor.runStandard` does for a phase. Both hooks are pass-throughs
    // to the caller's `onPhaseStart`/`onPhaseEnd` (`runner.ts`), no-ops when a
    // caller supplies none — so this is inert in production and is the only
    // signal an external consumer has that a branch ran at all. Without it the
    // evals harness measured the parent window, found no row to hang it on, and
    // silently dropped 61% of a case's cost on the floor.
    //
    // `finally`, because a window this side opened must not be left open by a
    // throw: the consumer's rule for an unclosed window is indistinguishable
    // from "never started".
    await this.reporter.onStart(label);
    let outcome: BranchOutcome | undefined;
    try {
      outcome = await this.runBranchAttempts(session, phase, branch, label, outputs, policy);
      return outcome;
    } finally {
      await this.reporter.onEnd(
        label,
        outcome
          ? {
              phase: label,
              success: outcome.result.success,
              output: outcome.result.output ?? "",
              error: outcome.result.success ? undefined : outcome.result.error,
            }
          : { phase: label, success: false, output: "", error: "fan-out branch threw" },
      );
    }
  }

  /** The attempt loop — one branch's agent turn plus its one-shot soft retry. */
  private async runBranchAttempts(
    session: SandboxSession,
    phase: PhaseDefinition,
    branch: FanoutBranch,
    label: string,
    outputs: Readonly<Record<string, unknown>>,
    policy: { retries: number; then: "fail" | "complete" },
  ): Promise<BranchOutcome> {
    const rendered = buildPhasePrompt(this.branchPhase(phase, branch, label), this.run.ctx, this.run.assets, {
      phaseOutputs: outputs,
    });
    const prompt = this.withBranchContext(session, phase, branch, rendered);

    let attempt = 0;
    let providerRetried = false;
    for (;;) {
      const attemptLabel =
        attempt === 0 ? label : PhaseRef.branchRetry(phase.name, branch.name).format();
      const pr = await this.runBranchOnce(session, phase, branch, attemptLabel, prompt);

      if (pr.skipped) {
        // `running` (another instance owns this row) and `done` (resume) both
        // mean "not ours to do". A fan-out cannot abort the run the way a
        // standard phase does — its five siblings are mid-flight — so both are
        // reported as a non-failing no-op and the phase carries on.
        return {
          branch,
          label,
          deduped: true,
          result: { success: true, output: "", turns: 0, durationMs: 0 },
        };
      }

      const result = this.run.observeResult(pr.result);
      if (!providerRetried && isProviderError(result)) {
        log.warn("fan-out branch hit a provider error — retrying once", {
          phase: phase.name,
          branch: branch.name,
          error: result.error,
        });
        providerRetried = true;
        attempt += 1;
        continue;
      }
      const soft = !result.success && isSoftOutcome(result);
      if (!soft || attempt >= policy.retries) return { branch, label, result, deduped: false, prompt };

      log.info("fan-out branch came back soft — retrying once", {
        phase: phase.name,
        branch: branch.name,
        stopReason: result.stopReason,
      });
      attempt += 1;
    }
  }

  /**
   * Append the branch's `context_file` to its rendered prompt, if it declares
   * one.
   *
   * **LAST in the prompt, and that is §D4's ordering rather than convenience.**
   * Provider-side prompt caching is keyed on the request PREFIX, so the shared
   * head (skills, AGENTS.md, the diff summary) has to stay byte-identical across
   * the six branches and everything family-specific has to come after it. The
   * attached file is the most family-specific thing there is.
   *
   * Whether the read succeeded is LOGGED either way. A lost seed used to be
   * invisible from outside the transcript — it is now one grep on the harness
   * log, which is what turned a 22%-of-branches defect into something anybody
   * could have found in a minute.
   */
  private withBranchContext(
    session: SandboxSession,
    phase: PhaseDefinition,
    branch: FanoutBranch,
    prompt: string,
  ): string {
    const relPath = branch.context_file?.trim();
    if (!relPath) return prompt;

    if (!HOST_READABLE_WORKSPACE[this.run.backend]) {
      log.info("backend has no host-readable workspace — the branch is given the path instead", {
        phase: phase.name,
        branch: branch.name,
        backend: this.run.backend,
        path: relPath,
      });
      return `${prompt.trimEnd()}\n\n${branchContextPointer(relPath)}`;
    }

    const section = branchContextSection(session.hostAgentCwd, relPath);
    if (section.ok) {
      log.debug("attached a fan-out branch's context file", {
        phase: phase.name,
        branch: branch.name,
        path: relPath,
      });
    } else {
      // `warn`, not `info`: on every workflow that declares `context_file` this
      // is a deterministic phase's artifact failing to reach the pass that was
      // built to consume it, and the pass will still run.
      log.warn("fan-out branch context file could not be read — the pass runs UNSEEDED", {
        phase: phase.name,
        branch: branch.name,
        path: relPath,
        hostAgentCwd: session.hostAgentCwd,
        reason: section.reason,
      });
    }
    return `${prompt.trimEnd()}\n\n${section.text}`;
  }

  /** One ledgered agent turn for a branch, under its own AGENT span. */
  private async runBranchOnce(
    session: SandboxSession,
    phase: PhaseDefinition,
    branch: FanoutBranch,
    label: string,
    prompt: string,
  ) {
    const { workflowName, taskId, triggerId, githubAccess, workflowId, backend } = this.run;
    const config = this.branchConfig(phase, branch, label);
    const model = config.model;

    const attrs = {
      "workflow.name": workflowName,
      "phase.name": label,
      "workflow.run_id": workflowId,
      "trigger.id": triggerId,
      "task.id": taskId,
      repo: githubAccess.owner ? `${githubAccess.owner}/${githubAccess.repo}` : githubAccess.repo,
      "sandbox.backend": backend,
      "fanout.parent": phase.name,
      "fanout.branch": branch.name,
      model,
      [OPENINFERENCE_SPAN_KIND]: OPENINFERENCE_CHAIN,
    };

    return runLedgeredPhase(
      attrs,
      {
        dedupKey: `${workflowName}:${label}`,
        phaseName: label,
        taskId,
        triggerId,
        repo: githubAccess.repo,
        owner: githubAccess.owner,
        workflowRunId: workflowId,
      },
      { ...this.run.ledger, store: this.run.store },
      (onSessionId) => {
        const { system, modelName } = splitProviderModel(model ?? "");
        const spanAttrs = safeSpanAttributes({
          "agent.runtime": "agentic-pi",
          "sandbox.backend": backend,
          "task.id": taskId,
          repo: githubAccess.repo,
          "github.profile": githubAccess.profile,
          model,
          variant: config.variant,
          "fanout.parent": phase.name,
          "fanout.branch": branch.name,
          "workflow.name": workflowName,
          "phase.name": label,
          [OI.SPAN_KIND]: SpanKind.AGENT,
          ...(modelName ? { [OI.LLM_MODEL_NAME]: modelName } : {}),
          ...(system ? { [OI.LLM_SYSTEM]: system } : {}),
        });
        // The AGENT span is opened per branch and nests under the phase span
        // `runLedgeredPhase` just opened. `withSpan` runs on the OTel
        // AsyncLocalStorage context manager and `AgentSpanTree` snapshots its
        // parent in the constructor, so concurrent branches do not mis-parent
        // each other's turn/tool spans.
        return withSpan("lastlight.agent.execute", spanAttrs, (span) =>
          session.runAgent(prompt, config, { onSessionId, span }),
        );
      },
    );
  }

  /**
   * `skip_satisfied_branches`: each gated branch's `until_bash` BEFORE any
   * agent starts; a branch whose gate already closes gets a done outcome and
   * no session. Sequential, for the reason {@link runGates} is — and before
   * the pool, so no branch's turns interleave with a blocking gate.
   */
  private async preGate(
    session: SandboxSession,
    phase: PhaseDefinition,
    branches: readonly FanoutBranch[],
  ): Promise<Map<FanoutBranch, BranchOutcome>> {
    const settled = new Map<FanoutBranch, BranchOutcome>();
    for (const branch of branches) {
      if (!branch.until_bash?.trim()) continue;
      if (await this.runCancelled()) break;
      const label = PhaseRef.branch(phase.name, branch.name).format();
      const probe: BranchOutcome = { branch, label, deduped: true, result: { success: true, output: "", turns: 0, durationMs: 0 } };
      const gate = await this.runBranchGate(session, phase, probe);
      if (!gate?.met) continue;
      log.info("fan-out branch gate already closed — no session", { phase: phase.name, branch: branch.name });
      settled.set(branch, { ...probe, gate });
    }
    return settled;
  }

  /**
   * Every non-deduped branch's gate, recording each verdict on its outcome.
   *
   * AFTER the join, and SEQUENTIALLY. `InProcessSandbox.runCommand` is a
   * `spawnSync` — it blocks the event loop — so interleaving a gate with the
   * agent turns would serialise the whole fan-out on the very backend (`none`)
   * the fan-out exists to speed up.
   */
  private async runGates(session: SandboxSession, phase: PhaseDefinition, outcomes: BranchOutcome[]): Promise<void> {
    for (const outcome of outcomes) {
      if (outcome.deduped) continue;
      if (await this.runCancelled()) return;
      outcome.gate = await this.runBranchGate(session, phase, outcome);
    }
  }

  /**
   * Re-run one branch whose gate did not close, with the gate's output as the
   * instruction — `on_branch_gate_failure`.
   *
   * Its own ledger row (`<phase>_branch_<name>_regate`) and its own phase
   * window, for the same reason every branch has one: the evals harness
   * attributes cost by window, and a turn outside any window is billed to
   * nothing.
   *
   * A re-run that succeeds replaces the branch's result; one that fails leaves
   * the first attempt's result standing, because its rows are still on disk
   * and a failed correction does not un-write them.
   */
  private async rerunForGate(session: SandboxSession, phase: PhaseDefinition, outcome: BranchOutcome): Promise<void> {
    const label = PhaseRef.branchRegate(phase.name, outcome.branch.name).format();
    const command = outcome.branch.until_bash?.trim() ?? "";
    const prompt = `${(outcome.prompt ?? "").trimEnd()}\n\n${gateRetrySection(command, outcome.gate?.output ?? "")}`;
    log.info("fan-out branch gate did not close — re-running the branch once with the gate's output", {
      phase: phase.name,
      branch: outcome.branch.name,
    });

    await this.reporter.onStart(label);
    let result: ExecutionResult | undefined;
    try {
      const pr = await this.runBranchOnce(session, phase, outcome.branch, label, prompt);
      if (pr.skipped) return;
      result = this.run.observeResult(pr.result);
      if (result.success) outcome.result = result;
      else {
        log.warn("fan-out branch re-run failed — the first attempt's result stands", {
          phase: phase.name,
          branch: outcome.branch.name,
          stopReason: result.stopReason,
        });
      }
    } finally {
      await this.reporter.onEnd(
        label,
        result
          ? { phase: label, success: result.success, output: result.output ?? "", error: result.error }
          : { phase: label, success: false, output: "", error: "fan-out gate re-run threw" },
      );
    }
  }

  /**
   * A branch's `until_bash`, recorded as its own `<phase>_branch_<name>_check`
   * row, and returned so `on_branch_gate_failure` can act on it.
   *
   * Without that key it is observational — what the six chained survey phases
   * did, each a `generic_loop: { max_iterations: 1, until_bash: … }` that ran
   * the gate once and ended either way. With it, a gate that ran and said no
   * buys the branch one directed re-run and then runs again, recording a
   * second `_check` row under the same label.
   *
   * Like the generic loop's check row it bypasses the dedup ledger: a condition
   * must be re-evaluated every time it is asked, and `success` records whether
   * the check RAN, not what it said.
   */
  private async runBranchGate(
    session: SandboxSession,
    phase: PhaseDefinition,
    outcome: BranchOutcome,
  ): Promise<GateVerdict | undefined> {
    const command = outcome.branch.until_bash?.trim();
    if (!command) return undefined;

    const { workflowName, triggerId, githubAccess, workflowId, store: db } = this.run;
    const label = PhaseRef.branchCheck(phase.name, outcome.branch.name).format();
    const startedAt = Date.now();
    const executionId = db ? randomUUID() : undefined;

    if (db && executionId) {
      try {
        await db.executions.recordStart({
          id: executionId,
          triggerType: "webhook",
          triggerId,
          skill: `${workflowName}:${label}`,
          owner: githubAccess.owner,
          repo: githubAccess.repo,
          startedAt: new Date(startedAt).toISOString(),
          workflowRunId: workflowId,
        });
      } catch (err) {
        log.warn("Failed to record fan-out branch check row", { label, err });
      }
    }

    let met = false;
    let error: string | undefined;
    let timedOut = false;
    let output = "";
    try {
      validateShellCommand(command);
      const res = await session.runCommand(
        { kind: "bash", command },
        this.branchConfig(phase, outcome.branch, label),
        { timeoutSeconds: this.gateTimeoutSeconds(phase, outcome.branch), writeSession: false },
      );
      met = res.success;
      timedOut = res.stopReason === "error_timeout";
      output = res.output ?? "";
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    if (!met) {
      log.info("fan-out branch gate did not close", {
        phase: phase.name,
        branch: outcome.branch.name,
        error,
      });
    }

    if (db && executionId) {
      try {
        await db.executions.recordFinish(executionId, {
          success: error === undefined,
          error,
          turns: 0,
          durationMs: Date.now() - startedAt,
          stopReason: error !== undefined ? "error_fatal" : met ? "condition_met" : "condition_not_met",
        });
      } catch (err) {
        log.warn("Failed to finish fan-out branch check row", { label, err });
      }
    }
    return { met, ran: error === undefined, timedOut, output };
  }

  /**
   * Record the shared sandbox's CPU / memory on its own `<phase>_sandbox` row.
   *
   * On docker every branch is a `docker exec` into ONE container, so the cgroup
   * total belongs to no single branch. It goes on one row, once, rather than
   * split across the branch rows — an even split would imply a precision the
   * cgroup does not have. It is bookkeeping, not work: its `stopReason` is
   * {@link RESOURCE_USAGE_STOP_REASON}, which the stats rollups leave out of
   * every execution and outcome count (its CPU still sums) and the dashboard
   * draws no card for. `success: true` only says the reading was recorded.
   */
  private async recordSandboxUsage(
    phase: PhaseDefinition,
    startedAt: number,
    usage: ResourceUsage | undefined,
  ): Promise<void> {
    const { workflowName, triggerId, githubAccess, workflowId, store: db } = this.run;
    if (!db || !usage) return;
    const executionId = randomUUID();
    try {
      await db.executions.recordStart({
        id: executionId,
        triggerType: "webhook",
        triggerId,
        skill: `${workflowName}:${PhaseRef.sandbox(phase.name).format()}`,
        owner: githubAccess.owner,
        repo: githubAccess.repo,
        startedAt: new Date(startedAt).toISOString(),
        workflowRunId: workflowId,
      });
      await db.executions.recordFinish(executionId, {
        success: true,
        turns: 0,
        durationMs: Date.now() - startedAt,
        stopReason: RESOURCE_USAGE_STOP_REASON,
        ...usage,
      });
    } catch (err) {
      log.warn("Failed to record fan-out sandbox usage row", { phase: phase.name, err });
    }
  }

  // ── Reporting ──────────────────────────────────────────────────────────────

  /**
   * Fold the branches into one node outcome.
   *
   * `then: "complete"` (the default) is what makes a fan-out a fan-out: it
   * gathers independent evidence, so one branch coming back empty must not
   * discard the other five. The six survey phases already had this — a chained
   * phase with `on_soft_failure: { retries: 1, then: complete }` — and it was
   * worth having: without it a single degenerate turn hard-failed the run, which
   * records no `assessedHeadShaByWorkflow` and hands `crons/check-prs-awaiting-review.yaml` something
   * to re-dispatch every thirty minutes forever.
   *
   * A HARD branch failure is reported failed, but when a sibling succeeded the
   * phase still succeeds and the failed row is marked `tolerated`, so the
   * scheduler does not fail the workflow over it: one site investigator's
   * provider error used to mark a posted review `failed`, and a failed run
   * leaves the head unassessed for the review sweep to re-dispatch. A fan-out
   * where every branch failed is not a success.
   */
  private async report(
    phase: PhaseDefinition,
    outcomes: BranchOutcome[],
    policy: { retries: number; then: "fail" | "complete" },
  ): Promise<PhaseOutcome> {
    const results: PhaseResult[] = outcomes.map((o) => ({
      phase: o.label,
      success: o.result.success || (isSoftOutcome(o.result) && policy.then === "complete"),
      output: o.result.output ?? "",
      error: o.result.success ? undefined : o.result.error,
      modelTemplate: o.branch.model ?? phase.model,
    }));

    const failed = results.filter((r) => !r.success);
    const succeeded = results.length - failed.length;
    const summary =
      `${succeeded}/${results.length} branches` +
      (failed.length ? ` (failed: ${failed.map((r) => r.phase).join(", ")})` : "");

    // Every branch's output is addressable downstream under its own label, and
    // the phase's own key carries the joined text so `{{phaseOutputs.<phase>}}`
    // and an `output_var` keep meaning something.
    const outputVars: Record<string, unknown> = {};
    for (const o of outcomes) outputVars[o.label] = o.result.output ?? "";
    const joined = outcomes.map((o) => o.result.output ?? "").join("\n\n");
    outputVars[phase.name] = joined;
    if (phase.output_var) outputVars[phase.output_var] = joined;

    if (failed.length === results.length && results.length > 0) {
      const error = `every fan-out branch failed: ${failed.map((r) => r.error ?? r.phase).join("; ")}`;
      await this.reporter.onEnd(phase.name, { phase: phase.name, success: false, output: "", error });
      await this.reporter.step(phase.name, "failed", phase.messages?.on_failure);
      return { results, status: "failed", outputVars };
    }

    for (const r of failed) r.tolerated = true;
    await this.reporter.persistPhase(phase.name, summary);
    await this.reporter.onEnd(phase.name, { phase: phase.name, success: true, output: joined });
    await this.reporter.step(phase.name, "done", phase.messages?.on_success);
    return { results, status: "succeeded", outputVars };
  }

  // ── Resolution helpers ─────────────────────────────────────────────────────

  /**
   * `min(declared, backend ceiling)`, logged when the host has the last word so
   * an operator who set `max_concurrent: 6` and saw sequential timings can find
   * out why from the log rather than from this file.
   */
  private resolveConcurrency(phase: PhaseDefinition, branchCount: number): number {
    const declared = resolveTemplatedNumber(
      phase.max_concurrent,
      this.run.ctx,
      `${phase.name}.max_concurrent`,
      this.run.ledger.logger,
    );
    const wanted = Math.max(1, declared ?? branchCount);
    const ceiling = BACKEND_MAX_CONCURRENT[this.run.backend] ?? 1;
    const effective = Math.min(wanted, ceiling, Math.max(1, branchCount));
    if (effective < wanted) {
      log.info("clamping fan-out concurrency for this backend", {
        phase: phase.name,
        backend: this.run.backend,
        requested: wanted,
        effective,
        reason:
          this.run.backend === "gondolin"
            ? "gondolin boots a QEMU micro-VM per agent session in the harness process"
            : "concurrent agent turns are unverified on this backend",
      });
    }
    return effective;
  }

  /** The phase-level config — what opens the shared session. */
  private phaseConfig(phase: PhaseDefinition): ExecutorConfig {
    const { model, variant } = this.resolveModelVariant(phase.model, phase.variant, phase.name);
    const base = phaseConfigFor(this.run.config, phase, this.run.assets, this.run.ctx, this.run.ledger.logger);
    return {
      ...base,
      ...(model ? { model } : {}),
      ...(variant ? { variant } : {}),
      telemetry: {
        workflowName: this.run.workflowName,
        phaseName: phase.name,
        triggerId: this.run.triggerId,
        workflowRunId: this.run.workflowId,
      },
    };
  }

  /**
   * The per-branch config. Two things vary and both matter:
   * `telemetry.phaseName` (which is `skillBundleKey`, so each branch stages into
   * its OWN `.lastlight-skills/<label>/` and concurrent branches cannot clobber
   * each other's catalogue) and `skillPaths` when the branch overrides skills.
   */
  private branchConfig(phase: PhaseDefinition, branch: FanoutBranch, label: string): ExecutorConfig {
    const { model, variant } = this.resolveModelVariant(
      branch.model ?? phase.model,
      branch.variant ?? phase.variant,
      label,
      phase.name,
    );
    const base = phaseConfigFor(this.run.config, this.branchPhase(phase, branch, label), this.run.assets, this.run.ctx, this.run.ledger.logger);
    return {
      ...base,
      ...(model ? { model } : {}),
      ...(variant ? { variant } : {}),
      telemetry: {
        workflowName: this.run.workflowName,
        phaseName: label,
        triggerId: this.run.triggerId,
        workflowRunId: this.run.workflowId,
      },
    };
  }

  /**
   * The branch as a phase-shaped object, for the two engine helpers that take
   * one (`buildPhasePrompt`, `phaseConfigFor`).
   *
   * Built by hand rather than by spreading the branch over the phase: a spread
   * would carry `until_bash` and `branches` into something that looks like a
   * PhaseDefinition, and the prompt-cache ordering (§D4 — shared prefix first,
   * the family's obligations last) depends on this going through exactly the
   * same `buildPhasePrompt` path the six chained phases used.
   */
  private branchPhase(phase: PhaseDefinition, branch: FanoutBranch, label: string): PhaseDefinition {
    return {
      name: label,
      type: "agent",
      prompt: branch.prompt ?? phase.prompt,
      skill: branch.skills ? undefined : (branch.skill ?? (branch.skills ? undefined : phase.skill)),
      skills: branch.skills ?? (branch.skill ? undefined : phase.skills),
      unrestricted_egress: phase.unrestricted_egress,
      web_search: phase.web_search,
      sandbox_image: phase.sandbox_image,
      // Whole replacement, like `model` / `skills` — no per-class merge.
      command_policy: branch.command_policy ?? phase.command_policy,
    } as PhaseDefinition;
  }

  /** Mirrors `PhaseExecutor.resolveModelVariant` — YAML template first, then the resolver. */
  private resolveModelVariant(
    template: string | undefined,
    variantTemplate: string | undefined,
    taskName: string,
    fallbackTask?: string,
  ): { model?: string; variant?: string } {
    const render = (t: string | undefined): string | undefined =>
      t ? renderTemplate(t, this.run.ctx) : undefined;
    const model =
      render(template) || this.run.resolver.modelFor(taskName) ||
      (fallbackTask ? this.run.resolver.modelFor(fallbackTask) : undefined);
    const variant =
      render(variantTemplate) || this.run.resolver.variantFor(taskName) ||
      (fallbackTask ? this.run.resolver.variantFor(fallbackTask) : undefined);
    return { model, variant };
  }

  private gateTimeoutSeconds(phase: PhaseDefinition, branch: FanoutBranch): number {
    const own = resolveTemplatedNumber(
      branch.timeout_seconds ?? phase.timeout_seconds,
      this.run.ctx,
      `${phase.name}.${branch.name}.timeout_seconds`,
      this.run.ledger.logger,
    );
    if (own !== undefined) return own;
    // No budget of its own: the `until_bash` default from config
    // (`sandbox.untilBashTimeoutSeconds`, seeded as `timeouts.untilBashSeconds`)
    // — never a code literal (issue #385).
    // Resolved by the engine's own key constant and resolver, so a rename can't
    // leave this handler reading a stale path: `{ from }` with no default either
    // yields a positive (rounded-up) number or throws naming the key.
    const fallback = resolveTemplatedNumber(
      { from: UNTIL_BASH_TIMEOUT_KEY },
      this.run.ctx,
      `${phase.name}.${branch.name}.until_bash timeout (no timeout_seconds on the branch or phase)`,
      this.run.ledger.logger,
    );
    if (fallback === undefined) {
      throw new Error(`${phase.name}.${branch.name}: until_bash timeout did not resolve`);
    }
    return fallback;
  }
}

/** Build the app-registered `fanout` phase-type handler for a run. */
export function makeFanoutHandler(run: FanoutRunScope, reporter: PhaseReporter): PhaseTypeHandler {
  return new FanoutHandler(run, reporter);
}
