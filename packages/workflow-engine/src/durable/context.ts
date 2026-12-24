/**
 * `WorkflowContext` — the authoring surface a code-defined workflow sees, and
 * its closed kernel (#435, decision 22): `step`, `agent`, `bash`, `approval`,
 * `notify`, `sleep`, `admit`, `parallel`, `sandboxSession`. Only these touch
 * durability. Everything else (`reviewLoop`, `iterate`, a GitHub comment
 * helper, …) is a library function composing them. Adding a kernel method
 * needs a decision recorded in `09-decisions.md`.
 *
 * Every method is a thin layer over the {@link DurableStep} port, wrapped in
 * the step middleware chain. Step outputs are recorded, so a resumed run gets
 * the SAME `AgentResult` back for a completed step.
 *
 * Design rules every workflow follows (`docs/plans/durable-workflows/10-prerequisites.md`):
 * step names are explicit, unique and stable, with `:` as the separator; a
 * step failure is never caught in workflow code (a caught failure re-runs on
 * every replay — return failures as values, or let them fail the run); side
 * effects that leave the process get their own idempotent step.
 */

import type { AgentPort, AgentRunOpts, AssetLoader, LoggerPort, StepStatus, VerdictArtifactReader } from "../ports/ports.js";
import { noopLogger } from "../ports/ports.js";
import type { CommandSpec, ExecutionResult, ExecutorConfig, GitAccessProfile, ShellFileSpec } from "../core/types.js";
import { renderShellCommand, renderTemplate, type TemplateContext, type TemplateValueRenderer } from "../core/templates.js";
import { isSoftOutcome } from "../core/outcome.js";
import { parseReviewerVerdict } from "../core/verdict.js";
import type { WorkflowAssets, WorkflowInput } from "./define.js";
import { composeMiddleware, retryDefaults, timeouts, type StepMiddleware } from "./middleware.js";
import {
  admitSignal,
  approvalSignal,
  guardStepNames,
  isCancellation,
  type DurableStep,
  type Json,
  type StepEnv,
  type StepFn,
  type StepKind,
  type StepRetryPolicy,
} from "./step.js";

// ── Sandbox sessions (one workspace, many recorded steps) ────────────────────

/**
 * One provisioned sandbox/workspace that many agent turns and commands run in.
 * Opened by a {@link SandboxSessionPort}; core's adapter is a thin bracket over
 * the existing session API (`withAgentSession`).
 */
export interface SandboxSessionHandle {
  /** The agent's cwd as the harness sees it (for host-side reads of workspace files). */
  readonly hostAgentCwd?: string;
  runAgent(prompt: string, config: ExecutorConfig, opts: AgentRunOpts): Promise<ExecutionResult>;
  runCommand(spec: CommandSpec, config: ExecutorConfig, opts: AgentRunOpts): Promise<ExecutionResult>;
  /** Dispose the sandbox (after recording its resource usage). Called at most once. */
  close(): Promise<void>;
}

export interface SandboxSessionPort {
  open(req: {
    runId: string;
    /** The block's name; labels the session's usage row. */
    name: string;
    /** The session-level config: backend, egress, credential — fixed for every turn inside. */
    config: ExecutorConfig;
    opts: AgentRunOpts;
  }): Promise<SandboxSessionHandle>;
}

/**
 * The fallback when no {@link SandboxSessionPort} is wired: every turn goes
 * through the plain {@link AgentPort}, one provision per call. Correct, just
 * not shared.
 */
export function perCallSessions(agent: AgentPort): SandboxSessionPort {
  return {
    async open() {
      return {
        runAgent: (prompt, config, opts) => agent.runAgent(prompt, config, opts),
        runCommand: (spec, config, opts) => agent.runCommand(spec, config, opts),
        close: async () => {},
      };
    },
  };
}

/** Session-level options: what is fixed when the workspace is provisioned. */
export interface SandboxSessionOptions {
  /** Decides the credential/provider for the whole session (as a fan-out's phase model does). */
  model?: string;
  variant?: string;
  access?: GitAccessProfile;
  unrestrictedEgress?: boolean;
  webSearch?: boolean;
  sandboxImage?: "default" | "qa";
}

/** What a step inside a session can do. Every call is an individually recorded step. */
export interface DurableSandboxSession {
  /** @openworkflow-step kind=agent name=0 renamedFrom=1.renamedFrom */
  agent<P = never>(name: string, opts: AgentStepOptions<P>): Promise<AgentResult<P>>;
  /** @openworkflow-step kind=bash name=0 renamedFrom=2.renamedFrom */
  bash(name: string, command: BashCommand, opts?: BashStepOptions): Promise<AgentResult>;
  /**
   * A recorded step of deterministic TS that reads the SHARED workspace
   * host-side: `fn` gets the session's `hostAgentCwd` (undefined on a backend
   * whose workspace the harness cannot read). Running it provisions the
   * session, as any inner step does; a replay returns the record and never
   * provisions. How a dynamic fan-out reads the manifest a previous phase
   * wrote before it knows its branches.
   *
   * @openworkflow-step kind=step name=0 renamedFrom=2.renamedFrom
   */
  step<T>(name: string, fn: (env: AgentStepEnv) => Promise<T> | T, opts?: StepOptions): Promise<T>;
  /** Whether THIS execution has provisioned the sandbox yet (false while everything replays). */
  readonly opened: boolean;
}

// ── Results and options ──────────────────────────────────────────────────────

/** The serialisable slice of an {@link ExecutionResult} a step records. */
export interface AgentRecord {
  success: boolean;
  output: string;
  error?: string;
  stopReason?: string;
  sessionId?: string;
  costUsd?: number;
  durationMs?: number;
  usageLimitResetAt?: string;
  /**
   * What the step's {@link AgentStepOptions.turnHook} returned, recorded with
   * the turn (absent when the step named none, or the app wired no such hook).
   */
  hook?: Json;
}

/**
 * An app hook run INSIDE an agent step, right after its turn ends
 * ({@link AgentStepOptions.turnHook}; what the retired YAML engine called
 * `onPhaseEnd`). Its
 * return is recorded with the turn, so a replay neither re-runs it nor loses
 * what it said. It must not throw for a failed turn; a throw fails the
 * attempt like a throwing turn would.
 */
/**
 * An app effect ({@link WorkflowContext.effect}): side-effecting app code a
 * port names rather than imports (GitHub writes, run-row bookkeeping), run
 * INSIDE one recorded step, its return recorded. A replay returns the record
 * and never calls it again; a retried attempt calls it again, so an effect
 * that writes outside the process must be idempotent (design rule 4).
 */
export type AppEffect = (req: {
  runId: string;
  input: WorkflowInput;
  /** The step's name. */
  step: string;
  /** What the port passed (JSON). */
  args: Json;
  signal: AbortSignal;
}) => Promise<Json>;

export type TurnHook = (req: {
  runId: string;
  input: WorkflowInput;
  /** The agent step's name (a usage-limit resume reports the step it resumes). */
  step: string;
  result: AgentRecord;
  signal: AbortSignal;
}) => Promise<Json>;

/**
 * An agent or bash step's result. With a `parse` function, `value` is its
 * typed reading of the output, or `parseError` says why there is none. Parsing
 * runs on every execution over the RECORDED output (it is pure), so a parse
 * fix reaches parked runs without a version bump.
 */
export interface AgentResult<P = never> extends AgentRecord {
  value?: P;
  parseError?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  /** For `kind: "reply"` gates: the human's reply text. */
  reply?: string;
  reason?: string;
  by?: string;
  /** When the human answered (ISO 8601), as the app recorded it. */
  at?: string;
}

export interface ApprovalRequest {
  runId: string;
  gate: string;
  kind: "approve" | "reply";
  summary: string;
  /** Renders the "review & decide" message once the approval id (→ `approvalUrl`) exists. */
  message?: (approvalId: string) => string;
  artifact?: string;
  /**
   * The checklist step this gate holds (a key of the definition's
   * `checklist`): the app marks it `awaiting` once the gate row exists, and
   * posts the message beside the checklist rather than as a plain post.
   */
  step?: string;
}

/**
 * What a `ctx.notify` message is FOR, beside its text. Without it a message
 * is a standalone post (a reply, a note). With it, on a workflow that declares
 * a {@link WorkflowSpec.checklist} and runs where a checklist surface exists,
 * the message edits that one in-place status surface instead:
 *
 * - `step` + `status`: transition the checklist step `step` (a key from the
 *   definition's checklist) to `status`, with the message's first line as
 *   its detail. An empty message only transitions. No `status` keeps the
 *   step's current one.
 * - `footer`: set the surface's trailing footer (the YAML `final_message`).
 *
 * Without a checklist surface the app posts the message as a plain message
 * (and drops an empty one), as the retired YAML engine's per-phase comments did.
 */
export interface NotifyMeta {
  step?: string;
  status?: StepStatus;
  footer?: boolean;
  /**
   * A ledger effect for `step`, applied by the app beside the checklist edit
   * (the retired YAML engine's bookkeeping at the same moment):
   * - `"phase"`: append `step` to the run's phase history (the YAML
   *   `persistPhase`), for an agent/bash step run with `deferPhaseRecord`.
   * - `"failed"`: mark `step`'s latest execution row failed with the
   *   message's first line (the YAML BLOCKED verdict's `markLatestAsFailed`).
   */
  ledger?: "phase" | "failed";
  /**
   * Add `step` to the checklist as a new row (the YAML reporter's
   * `insertStep`: a re-review or fix cycle gets its own row) labelled
   * `label`, above `before` (default: the checklist's last declared step).
   * An existing row with that key is updated in place instead.
   */
  insert?: { label: string; before?: string };
}

/**
 * Live facts about the host a run executes on, for `requires_sandbox`-style
 * gates. Live, so read them only inside a `ctx.step` (the recorded answer is
 * what a replay sees).
 */
export interface HostInfo {
  /** The active sandbox backend (`docker`, `gondolin`, `none`, …). */
  sandbox: string;
  /** Whether the browser-QA sandbox image is built here (meaningful on docker). */
  qaImageAvailable(): boolean;
}

/** App-supplied services: agent execution, assets and snapshots, notify, approvals, admission, … */
export interface WorkflowServices {
  agent: AgentPort;
  assets: AssetLoader;
  /**
   * Where an agent step's prompt template comes from, when set; otherwise
   * `assets.loadPromptTemplate`. Core's is the prompt snapshot (decision 20):
   * the text a run first used, so a run resumed after a release that edited
   * the prompt still renders the one it started with.
   */
  prompts?: { load(runId: string, path: string): Promise<string> };
  /**
   * Where a {@link ScriptRef}'s bytes come from, when set; otherwise
   * `assets.loadScript`. Core's is the script snapshot: the bytes a run first
   * ran, so a parked run resumes under the script it started with.
   */
  scripts?: { load(runId: string, path: string): Promise<string> };
  /** Base executor config (sandbox, cwd, taskId plumbing) for every agent/bash step. */
  baseConfig: (input: WorkflowInput) => ExecutorConfig;
  /**
   * Extra prompt vars for an agent step on `model` (the step's own model,
   * else the base config's): the retired YAML engine's `promptContextFor`
   * port. Core's tells a runtime with no GitHub tools (claude-code) not to
   * publish its notes itself (`skipAgentPublish`, `hostPublishesArtifacts`).
   * Layered over the run vars, under the step's own `vars`.
   */
  promptContext?: (model: string | undefined) => Record<string, Json>;
  /**
   * How a var's value goes into an agent step's prompt: every `{{key}}` of a
   * prompt template and every `key: value` line of a skill-only step's
   * context. Core's wraps each value that is not on its trusted list in
   * untrusted-content markers (`renderPromptValue`). Absent: values go in as
   * they are. Never applied to commands, gate or notify messages, or
   * `ctx.render`, which are not agent prompts.
   */
  promptValue?: TemplateValueRenderer;
  approvals?: {
    /** Persist an approval row and post the "review & decide" message; returns its id. */
    request(req: ApprovalRequest): Promise<{ approvalId: string }>;
    /**
     * The decision already recorded for this gate, if any — the check before
     * parking, recorded as the step `approval:<gate>:check`. Signals are not buffered, so the approval row stays the source
     * of truth (covers a crash between "request" and "wait", and a decision
     * that lands before the run parks).
     */
    decision?(runId: string, gate: string): Promise<ApprovalDecision | null>;
  };
  /**
   * Admission backpressure. `park` hands the run's slot back and re-queues it
   * (no earlier than `notBefore`); admission sends `admitSignal(runId, key)`
   * when it re-admits the run. `granted` is the check before parking: true
   * when admission already re-admitted the run for `key`.
   */
  admission?: {
    park(runId: string, key: string, opts: { notBefore?: string }): Promise<void>;
    granted?(runId: string, key: string): Promise<boolean>;
  };
  /**
   * Post a message (rendered), or with `meta`, update the run's checklist
   * surface ({@link NotifyMeta}). Called once per `ctx.notify`, inside its
   * recorded step, so a replay never re-posts.
   */
  notify?: (runId: string, message: string, meta?: NotifyMeta) => Promise<void>;
  /** The host's sandbox facts, read by `requires_sandbox`-style gates through `ctx.host`. */
  host?: HostInfo;
  /** App hooks an agent step may name as its {@link AgentStepOptions.turnHook}. */
  turnHooks?: Readonly<Record<string, TurnHook>>;
  /** App effects a port may run by name ({@link WorkflowContext.effect}). */
  effects?: Readonly<Record<string, AppEffect>>;
  /** Reads a reviewer's verdict file for {@link AgentStepOptions.verdictFallback}. Absent → no fallback. */
  verdictReader?: VerdictArtifactReader;
  /** Opens shared sandboxes for `ctx.sandboxSession`. Absent → {@link perCallSessions}. */
  sessions?: SandboxSessionPort;
  /**
   * Core's middlewares (projection, codec, checkpoint, spans, cost, redaction),
   * outermost first. The engine puts retry defaults outside them and
   * timeouts inside them.
   */
  middleware?: readonly StepMiddleware[];
  /** Override the per-kind retry caps (`DEFAULT_RETRY`). */
  retry?: Partial<Record<StepKind, StepRetryPolicy>>;
  /** Override the per-kind attempt timeouts (`DEFAULT_TIMEOUT_MS`). */
  timeoutMs?: Partial<Record<StepKind, number>>;
  log?: LoggerPort;
}

export interface StepOptions {
  retry?: StepRetryPolicy;
  timeoutMs?: number;
  /** A previous name of this step, so a rename needs no version bump (decision 21). */
  renamedFrom?: string;
}

/** What an agent step's prompt appendix knows about where it runs. */
export interface AgentStepEnv extends StepEnv {
  /** Set inside `ctx.sandboxSession`: the shared workspace's agent cwd, host-side. */
  hostAgentCwd?: string;
}

export interface AgentStepOptions<P = never> {
  /**
   * Prompt template path, resolved through the layered AssetLoader. Omit for a
   * skill-only step: the agent is told to use `skills[0]`, with the run vars
   * named in `context` as its Context block.
   */
  prompt?: string;
  /**
   * A skill-only step's Context block: the run vars (`input.vars` + `vars`) to
   * list, in this order. Required when there is no `prompt`. Only these are
   * listed, so harness plumbing (`_`-prefixed keys, `gate`, `timeouts`, …) and
   * unwrapped copies of user text never reach the model; user text goes in
   * through `contextSnapshot`, which wraps it in the untrusted-content markers.
   * A key whose value is missing, null or empty is left out.
   */
  context?: readonly string[];
  /** Extra template variables merged over `input.vars`. */
  vars?: Record<string, Json>;
  model?: string;
  variant?: string;
  skills?: string[];
  timeoutSeconds?: number;
  access?: GitAccessProfile;
  unrestrictedEgress?: boolean;
  webSearch?: boolean;
  sandboxImage?: "default" | "qa";
  commandPolicy?: ExecutorConfig["commandPolicy"];
  /**
   * Tools whose LAST call in the turn must not have errored: one that did
   * fails the step, naming the tool and its error, however the turn ended.
   * For the call that is the step's job (`github_publish` on a step that
   * publishes), so a failure the agent only reports in its answer doesn't
   * pass as success (#634). A retry that succeeds clears an earlier failure;
   * a tool never called is no failure.
   */
  mustSucceed?: readonly string[];
  /**
   * Text appended after the rendered prompt, computed INSIDE the step, so a
   * file it reads is read once, when the step first runs, never on replay.
   */
  appendPrompt?: (env: AgentStepEnv) => string | Promise<string>;
  /**
   * Do not append this step to the run's phase history when its turn ends:
   * the workflow records it later with a `ctx.notify` carrying
   * `{ step, ledger: "phase" }` (a gated phase is recorded once its gate is
   * passed, a BLOCKED one never), as the retired YAML engine's `persistPhase` did.
   */
  deferPhaseRecord?: boolean;
  /**
   * A reviewer turn: when its output carries no `VERDICT:` marker and the
   * outcome is soft (a clean exit, `unknown`, truncated — never a hard
   * failure, so a stale file cannot mask one), recover the verdict from the
   * reviewer's `reviewer-verdict.md` through `services.verdictReader`, the
   * YAML reviewer loop's fallback. Read INSIDE the step, so a replay returns
   * the recorded result and never re-reads the file: the recovered turn is a
   * success whose output leads with `VERDICT: <verdict>`.
   */
  verdictFallback?: boolean;
  /**
   * The app hook (`services.turnHooks[turnHook]`) to run inside this step
   * once the turn ends, its return recorded as the result's `hook`: the YAML
   * engine's `onPhaseEnd` (core's fix-marker harvest drains the PR journal
   * here, so a replay never drains it twice). A name the app did not wire is
   * skipped.
   */
  turnHook?: string;
  /** Typed reading of a successful turn's output. A throw becomes `parseError`. */
  parse?: (output: string, result: AgentRecord) => P;
  /** Retry cap for a THROWING turn (default 2 attempts). */
  retry?: StepRetryPolicy;
  renamedFrom?: string;
}

/**
 * A shell script FILE a bash step runs (`workflows/scripts/<script>`, resolved
 * through the layered assets like a prompt, operator layers only, and
 * snapshotted per run). The text is never rendered: every value it needs is
 * an env var, and large documents are input files.
 */
export interface ScriptRef {
  /** Logical name under `workflows/scripts/`, e.g. `build/guardrails-gate.sh`. */
  script: string;
  /**
   * Parameters, set on this one command. An `undefined` value is not set.
   * Names are UPPER_SNAKE and values single-line (no `\n`, `\r` or NUL):
   * the step throws {@link ScriptEnvError} before it runs otherwise. Put
   * multi-line data in `files`.
   */
  env?: Record<string, string | number | boolean | undefined>;
  /**
   * Input files: env var name → content, written beside the staged script; the
   * env var holds the file's path. An `undefined` or empty value writes no file
   * and sets no var.
   */
  files?: Record<string, string | undefined>;
}

/**
 * Thrown by a bash step whose {@link ScriptRef} env would fail on some
 * backend: a name that is not UPPER_SNAKE, or a value carrying a newline,
 * carriage return or NUL. Docker passes env as `docker exec -e` argv and
 * refuses such a value while gondolin and `none` accept it, so without this
 * check a workflow passes its tests and local runs and fails on prod's first
 * event. Multi-line data is an input file (`files:`).
 */
export class ScriptEnvError extends Error {
  constructor(
    readonly step: string,
    readonly script: string,
    readonly key: string,
    readonly reason: "name" | "value",
  ) {
    super(
      reason === "name"
        ? `bash step "${step}" (script "${script}"): env name "${key}" must be UPPER_SNAKE ([A-Z_][A-Z0-9_]*)`
        : `bash step "${step}" (script "${script}"): env value for "${key}" contains a newline, carriage return or NUL; ` +
            `env values must be single-line, so pass multi-line data as an input file instead: ` +
            `files: { ${key}: … } (the env var then holds the file's path)`,
    );
    this.name = "ScriptEnvError";
  }
}

const SCRIPT_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SCRIPT_ENV_UNSAFE = /[\n\r\0]/;

/**
 * Refuse a {@link ScriptRef} whose env would fail on some backend (see
 * {@link ScriptEnvError}). A template-string command has no env to check.
 */
export function assertScriptEnv(step: string, command: BashCommand): void {
  if (typeof command === "string") return;
  for (const [k, v] of Object.entries(command.env ?? {})) {
    if (!SCRIPT_ENV_NAME.test(k)) throw new ScriptEnvError(step, command.script, k, "name");
    if (v !== undefined && SCRIPT_ENV_UNSAFE.test(String(v))) throw new ScriptEnvError(step, command.script, k, "value");
  }
  for (const k of Object.keys(command.files ?? {})) {
    if (!SCRIPT_ENV_NAME.test(k)) throw new ScriptEnvError(step, command.script, k, "name");
  }
}

/** What `ctx.bash` / `session.bash` run: a template string, or a script file. */
export type BashCommand = string | ScriptRef;

/** The step name as a `.lastlight-scripts/<dir>/` key. */
const scriptDirName = (step: string) => step.replace(/[^A-Za-z0-9._-]/g, "_");

export interface BashStepOptions {
  timeoutSeconds?: number;
  /**
   * The git access the command runs with, as {@link AgentStepOptions.access}:
   * on a pre-cloned workflow it is what puts the command's cwd in the
   * checkout (the YAML `type: bash` phase runs with the run's access). Absent:
   * none, the workspace root.
   */
  access?: GitAccessProfile;
  /** As {@link AgentStepOptions.deferPhaseRecord}. */
  deferPhaseRecord?: boolean;
  /**
   * A loop's exit check (the YAML `generic_loop.until_bash`): the result's
   * `success` is still the command's verdict, but the app records the check
   * as having RUN (`telemetry.conditionCheck`): verdict as stop reason, no
   * phase-history entry, no session transcript.
   */
  condition?: boolean;
  vars?: Record<string, Json>;
  retry?: StepRetryPolicy;
  renamedFrom?: string;
}

export interface ApprovalOptions {
  summary: string;
  /** `reply` gates wait for free text (explore's Socratic loop); default `approve`. */
  kind?: "approve" | "reply";
  /** Message template (rendered with `approvalId` available). */
  message?: string;
  /** Extra variables for `message` (agent output goes here, never into the template). */
  vars?: Record<string, Json>;
  artifact?: string;
  /** The checklist step the gate holds while it waits ({@link ApprovalRequest.step}). */
  step?: string;
  /**
   * The engine-side backstop for how long the run may stay parked. Gate
   * timeouts are Last Light's job (a sweep rejects overdue gates through the
   * decision path), so this sits well beyond them. Default one year.
   */
  timeout?: string;
}

export interface AdmitOptions {
  /** Do not re-admit before this ISO time (a usage-limit reset). */
  notBefore?: string;
  /** Engine-side backstop for the park. Default one year. */
  timeout?: string;
}

export interface WorkflowContext<O = Record<string, Json>> {
  /** The `workflow_runs` id. Never the engine's own run id. */
  readonly runId: string;
  readonly input: WorkflowInput;
  /** Template variables: `input.vars`. */
  readonly vars: Record<string, Json>;
  /** The options resolved and frozen at dispatch (decision 20). */
  readonly options: O;
  readonly log: LoggerPort;
  /** Render a `{{…}}` template over `vars` (plus `extra`). */
  render(template: string, extra?: Record<string, Json>): string;
  /**
   * The host's sandbox facts (`services.host`), if the app wired them. LIVE:
   * read only inside a `ctx.step`, so a replay sees the recorded answer.
   */
  readonly host?: HostInfo;

  /**
   * A recorded step for deterministic TS work (GitHub calls, file reads, …).
   *
   * @openworkflow-step kind=step name=0 renamedFrom=2.renamedFrom
   */
  step<T>(name: string, fn: StepFn<T>, opts?: StepOptions): Promise<T>;
  /**
   * Run the app effect `services.effects[effect]` with `args` as ONE recorded
   * step named `name`: how a port reaches app code that writes outside the
   * process (a GitHub post, a run-row write) without importing it. Its
   * return is recorded; a replay never calls it again. A retried attempt
   * does, so an effect that leaves the process must be idempotent. An
   * effect the app did not wire fails the step.
   *
   * @openworkflow-step kind=step name=0 renamedFrom=3.renamedFrom
   */
  effect<T extends Json = Json>(name: string, effect: string, args?: Json, opts?: StepOptions): Promise<T>;
  /**
   * One agent turn. A failed turn is a returned value (`success: false`), not
   * a throw. A provider usage limit parks the run through admission until the
   * limit resets, then resumes under `<name>:resume:<n>` — invisible here.
   *
   * @openworkflow-step kind=agent name=0 renamedFrom=1.renamedFrom
   */
  agent<P = never>(name: string, opts: AgentStepOptions<P>): Promise<AgentResult<P>>;
  /**
   * A deterministic command: a `{{…}}` template string rendered over the run
   * vars, or a {@link ScriptRef} (a script FILE by logical name, never
   * rendered, its parameters as env and input files).
   *
   * @openworkflow-step kind=bash name=0 renamedFrom=2.renamedFrom
   */
  bash(name: string, command: BashCommand, opts?: BashStepOptions): Promise<AgentResult>;
  /**
   * Pause for a human decision. A timeout counts as a rejection. A park point.
   *
   * Recorded as `approval:<gate>:request`, `approval:<gate>:check` and the
   * wait `approval:<gate>`; the graph node carries the wait's name.
   *
   * @openworkflow-step kind=approval name=0 recorded="approval:{name}"
   */
  approval(gate: string, opts: ApprovalOptions): Promise<ApprovalDecision>;
  /**
   * Post `message` (a template rendered over `vars`; pass agent output as a
   * VAR, never as the template). `meta` routes it onto the run's checklist
   * ({@link NotifyMeta}). One recorded step: a replay never re-posts.
   *
   * @openworkflow-step kind=notify name=0 recorded="notify:{name}"
   */
  notify(name: string, message: string, vars?: Record<string, Json>, meta?: NotifyMeta): Promise<void>;
  /** A park point. @openworkflow-step kind=sleep name=0 */
  sleep(name: string, duration: string): Promise<void>;
  /**
   * Give the run's admission slot back and wait to be re-admitted. `key` is
   * unique per park. A park point; recorded as `admit:<key>:park`,
   * `admit:<key>:check` and the wait `admit:<key>`.
   *
   * @openworkflow-step kind=admit name=0 recorded="admit:{name}"
   */
  admit(key: string, opts?: AdmitOptions): Promise<void>;
  /**
   * Run `fn` over `items` with at most `max` in flight. Each branch names its
   * steps uniquely (suffix with the item id). If a lane throws, no NEW item
   * starts, but every lane already running is awaited before the first error
   * is re-thrown: no agent turn is left running (and billing) after the run
   * was rescheduled or failed, and no session is closed under a live turn.
   *
   * @openworkflow-parallel items=0 fn=2
   */
  parallel<I, R>(items: readonly I[], opts: { max: number }, fn: (item: I, index: number) => Promise<R>): Promise<R[]>;
  /**
   * Run `fn` with ONE sandbox shared by every `session.agent` / `session.bash`
   * inside it — the durable form of the YAML `type: fanout`.
   *
   * The block is not a step: it runs on every execution. The steps inside are.
   * The sandbox is provisioned lazily by the first inner step that actually
   * executes, so a block whose steps all replay provisions nothing. It is
   * closed when `fn` settles, either way, and torn down at once if the run is
   * cancelled.
   *
   * @openworkflow-inline fn=2
   */
  sandboxSession<T>(name: string, opts: SandboxSessionOptions, fn: (session: DurableSandboxSession) => Promise<T>): Promise<T>;
}

// ── Implementation ───────────────────────────────────────────────────────────

/** How many usage-limit parks one agent step may take before the limit result is returned as is. */
export const MAX_USAGE_LIMIT_RESUMES = 10;
const USAGE_LIMIT_MIN_MS = 5 * 60_000;
const USAGE_LIMIT_MAX_MS = 7 * 86_400_000;
const USAGE_LIMIT_UNKNOWN_MS = 60 * 60_000;

/**
 * When a usage-limited run may be re-admitted: the reported reset, clamped to
 * at least 5 minutes and at most 7 days from `now`; 1 hour when unknown.
 */
export function usageLimitNotBefore(resetAt: string | undefined, now: number): string {
  const reset = resetAt ? Date.parse(resetAt) : NaN;
  const wait = Number.isFinite(reset)
    ? Math.min(USAGE_LIMIT_MAX_MS, Math.max(USAGE_LIMIT_MIN_MS, reset - now))
    : USAGE_LIMIT_UNKNOWN_MS;
  return new Date(now + wait).toISOString();
}

/**
 * How many capacity parks one agent or bash step may take after its sandbox
 * was refused for quota (`stopReason: "error_quota"`: a k8s ResourceQuota
 * rejected the pod) before the rejection is returned as the step's result.
 * With {@link quotaNotBefore}'s backoff that is about 2.3 hours of waiting.
 */
export const MAX_QUOTA_RESUMES = 30;
const QUOTA_MIN_MS = 30_000;
const QUOTA_MAX_MS = 5 * 60_000;

/**
 * When a quota-rejected run may be re-admitted after its `attempt`-th
 * rejection (1-based): 30 s, doubling, at most 5 minutes from `now`. A delay
 * at all because admission would otherwise re-admit the run the moment a Last
 * Light slot is free, which says nothing about the cluster's quota.
 */
export function quotaNotBefore(attempt: number, now: number): string {
  const wait = Math.min(QUOTA_MAX_MS, QUOTA_MIN_MS * 2 ** Math.max(0, Math.min(attempt - 1, 20)));
  return new Date(now + wait).toISOString();
}

/**
 * A thrown error that means the sandbox was refused for quota, not that it
 * failed. Duck-typed on `stopReason` (core's `QuotaExceededError` carries it),
 * since the kernel knows no backend. A sandbox session's lazy provision throws
 * it; a direct turn's executor already returns it as a result.
 */
function quotaRejection(err: unknown): AgentRecord | null {
  if ((err as { stopReason?: unknown } | null)?.stopReason !== "error_quota") return null;
  return { success: false, output: "", error: err instanceof Error ? err.message : String(err), stopReason: "error_quota" };
}

/** The target of a step, or a quota rejection of its sandbox as the step's result. */
async function resolveTarget(target: Promise<ExecTarget>): Promise<ExecTarget | AgentRecord> {
  try {
    return await target;
  } catch (err) {
    const rejected = quotaRejection(err);
    if (rejected) return rejected;
    throw err;
  }
}

/** The engine-side park backstop. Last Light's own sweeps act long before it. */
const PARK_BACKSTOP = "365d";
/** Grace on top of a turn's own `timeoutSeconds`, so the executor's richer timeout result normally wins. */
const TURN_TIMEOUT_GRACE_MS = 30_000;

function toRecord(r: ExecutionResult): AgentRecord {
  const out: AgentRecord = { success: r.success, output: r.output ?? "" };
  if (r.error !== undefined) out.error = r.error;
  if (r.stopReason !== undefined) out.stopReason = r.stopReason;
  if (r.sessionId !== undefined) out.sessionId = r.sessionId;
  if (r.costUsd !== undefined) out.costUsd = r.costUsd;
  if (r.durationMs !== undefined) out.durationMs = r.durationMs;
  if (r.usageLimitResetAt !== undefined) out.usageLimitResetAt = r.usageLimitResetAt;
  return out;
}

function skillPrompt(
  skills: readonly string[],
  vars: Record<string, Json>,
  keys: readonly string[] | undefined,
  value?: TemplateValueRenderer,
): string {
  if (!skills.length) throw new Error("agent step needs a prompt or at least one skill");
  if (!keys) throw new Error("a skill-only agent step must name its context keys (`context: [...]`)");
  const [primary, ...rest] = skills;
  const context = keys
    .map((k) => [k, vars[k]] as const)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => {
      const text = typeof v === "object" ? JSON.stringify(v) : String(v);
      return `${k}: ${value ? value(k, v, text) : text}`;
    })
    .join("\n");
  return [
    `Use the **${primary}** skill to handle this request.`,
    rest.length ? `Other skills available if you need them: ${rest.join(", ")}.` : "",
    "Context:",
    context,
  ]
    .filter(Boolean)
    .join("\n");
}

function parseWith<P>(record: AgentRecord, parse?: (output: string, result: AgentRecord) => P): AgentResult<P> {
  if (!parse || !record.success) return { ...record };
  try {
    return { ...record, value: parse(record.output, record) };
  } catch (err) {
    return { ...record, parseError: err instanceof Error ? err.message : String(err) };
  }
}

type Exec = Pick<SandboxSessionHandle, "runAgent" | "runCommand">;
interface ExecTarget {
  exec: Exec;
  hostAgentCwd?: string;
}

export interface CreateContextArgs {
  /** The engine's port for this execution of the run. */
  step: DurableStep;
  services: WorkflowServices;
  runId: string;
  input: WorkflowInput;
  /**
   * The workflow's declared `assets` (#435 Phase 6, decision 9). When set, an
   * agent step naming a prompt or skill not in it fails before it runs, naming
   * the missing declaration, so a declaration cannot silently go stale.
   * Absent (a definition that declares none): nothing is checked.
   */
  declared?: { workflow: string; assets: WorkflowAssets };
}

/** Thrown by an agent step naming a prompt or skill its workflow does not declare in `assets`. */
export class UndeclaredAssetError extends Error {
  constructor(
    readonly workflow: string,
    readonly step: string,
    readonly kind: "prompt" | "skill",
    readonly asset: string,
  ) {
    super(
      `workflow "${workflow}" step "${step}" uses ${kind} "${asset}", which is not declared in its assets: ` +
        `add it to defineWorkflow({ assets: { ${kind}s: [...] } })`,
    );
    this.name = "UndeclaredAssetError";
  }
}

/**
 * Refuse a prompt or skill missing from `declared` (see
 * {@link CreateContextArgs.declared}). Exported for app effects that load a
 * prompt themselves (core's survey effect).
 */
export function assertDeclaredAsset(
  declared: CreateContextArgs["declared"],
  step: string,
  kind: "prompt" | "skill",
  asset: string,
): void {
  if (!declared) return;
  const list = kind === "prompt" ? declared.assets.prompts : declared.assets.skills;
  if (!list.includes(asset)) throw new UndeclaredAssetError(declared.workflow, step, kind, asset);
}

/**
 * Build the context for ONE execution of a run. Build a fresh one per
 * execution: the duplicate-name guard and the session bookkeeping are
 * per-execution state.
 */
export function createWorkflowContext<O = Record<string, Json>>(args: CreateContextArgs): WorkflowContext<O> {
  const { services, runId, input } = args;
  // Outermost: the name guard (a duplicate is refused before any middleware
  // sees it), then retry defaults, so every middleware sees the resolved
  // policy. Then core's chain. Timeouts sit innermost, closest to the
  // engine: a timeout aborts the whole attempt core's middlewares wrap.
  const step = guardStepNames(
    composeMiddleware(args.step, [
      retryDefaults(services.retry),
      ...(services.middleware ?? []),
      timeouts(services.timeoutMs),
    ]),
  );
  const log = services.log ?? noopLogger;
  const render = (template: string, extra?: Record<string, Json>) =>
    renderTemplate(template, { ...input.vars, ...extra } as unknown as TemplateContext);
  const taskId = typeof input.vars.taskId === "string" ? input.vars.taskId : undefined;
  const githubAccess = (profile: GitAccessProfile) => ({
    owner: String(input.vars.owner ?? ""),
    repo: String(input.vars.repo ?? ""),
    profile,
  });

  /**
   * Every step's config carries its own name as `telemetry.phaseName`. That
   * key is the skill-bundle key, so concurrent steps in one workspace stage
   * into separate directories instead of clobbering each other's catalogue.
   */
  const stepConfig = (name: string): ExecutorConfig => {
    const base = services.baseConfig(input);
    return { ...base, telemetry: { ...base.telemetry, phaseName: name } };
  };

  const direct = async (): Promise<ExecTarget> => ({ exec: services.agent });

  /** The reviewer's verdict file, through `services.verdictReader` (undefined without one, or on a failed read). */
  const readVerdictFile = (config: ExecutorConfig) => {
    try {
      return services.verdictReader?.read({
        config,
        repo: String(input.vars.repo ?? ""),
        issueDir: typeof input.vars.issueDir === "string" ? input.vars.issueDir : "",
        taskId: taskId ?? "",
      });
    } catch {
      return undefined;
    }
  };

  /**
   * {@link AgentStepOptions.verdictFallback}: the YAML reviewer loop's
   * `verdictReader` recovery. Only from a file this turn wrote: one whose text
   * is what it was before the turn (`before`) is an earlier attempt's or
   * cycle's verdict, not this one's (#655).
   */
  const recoverVerdict = (
    name: string,
    result: ExecutionResult,
    config: ExecutorConfig,
    before: ReturnType<typeof readVerdictFile>,
  ): ExecutionResult => {
    if (!services.verdictReader || !isSoftOutcome(result)) return result;
    const output = (result.output || "").trim();
    if (!parseReviewerVerdict(output).viaFallback) return result;
    const fromFile = readVerdictFile(config);
    if (!fromFile) return result;
    if (before?.text !== undefined && fromFile.text === before.text) {
      log.warn("reviewer-verdict.md is unchanged since before the turn — not this turn's verdict, not recovered", { step: name });
      return result;
    }
    log.warn("reviewer stdout missing VERDICT marker — recovered from reviewer-verdict.md", { step: name, verdict: fromFile.verdict });
    return { ...result, success: true, error: undefined, output: `VERDICT: ${fromFile.verdict}\n${output}` };
  };

  const runTurn = (
    name: string,
    opts: AgentStepOptions<unknown>,
    target: (env: StepEnv) => Promise<ExecTarget>,
    /** The step a usage-limit resume belongs to (the hook's `step`). */
    hookStep = name,
  ) =>
    step.run<AgentRecord>(
      name,
      async (env) => {
        const resolved = await resolveTarget(target(env));
        if (!("exec" in resolved)) return resolved;
        const { exec, hostAgentCwd } = resolved;
        const config = stepConfig(name);
        if (opts.model) config.model = opts.model;
        const promptVars = { ...services.promptContext?.(config.model), ...opts.vars };
        const base = opts.prompt
          ? renderTemplate(
              services.prompts ? await services.prompts.load(runId, opts.prompt) : services.assets.loadPromptTemplate(opts.prompt),
              { ...input.vars, ...promptVars } as unknown as TemplateContext,
              { value: services.promptValue },
            )
          : skillPrompt(opts.skills ?? [], { ...input.vars, ...promptVars }, opts.context, services.promptValue);
        const appendix = opts.appendPrompt ? await opts.appendPrompt({ ...env, hostAgentCwd }) : "";
        const prompt = appendix ? `${base.trimEnd()}\n\n${appendix}` : base;
        if (opts.deferPhaseRecord) config.telemetry = { ...config.telemetry, deferPhaseRecord: true };
        if (opts.variant) config.variant = opts.variant;
        if (opts.skills?.length) config.skillPaths = services.assets.resolveSkillPaths(opts.skills);
        if (opts.unrestrictedEgress !== undefined) config.unrestrictedEgress = opts.unrestrictedEgress;
        if (opts.webSearch !== undefined) config.webSearch = opts.webSearch;
        if (opts.sandboxImage !== undefined) config.sandboxImage = opts.sandboxImage;
        if (opts.commandPolicy !== undefined) config.commandPolicy = opts.commandPolicy;
        if (opts.mustSucceed?.length) config.mustSucceed = [...opts.mustSucceed];
        // The verdict file as it stands before the turn, so only one the turn
        // writes can stand in for a missing marker (#655).
        const verdictBefore = opts.verdictFallback ? readVerdictFile(config) : undefined;
        const result = await exec.runAgent(prompt, config, {
          taskId,
          timeoutSeconds: opts.timeoutSeconds,
          githubAccess: opts.access ? githubAccess(opts.access) : undefined,
          signal: env.signal,
        });
        const record = toRecord(opts.verdictFallback ? recoverVerdict(name, result, config, verdictBefore) : result);
        const hook = opts.turnHook ? services.turnHooks?.[opts.turnHook] : undefined;
        if (hook) record.hook = await hook({ runId, input, step: hookStep, result: record, signal: env.signal });
        return record;
      },
      {
        kind: "agent",
        retry: opts.retry,
        timeoutMs: opts.timeoutSeconds ? opts.timeoutSeconds * 1000 + TURN_TIMEOUT_GRACE_MS : undefined,
        renamedFrom: opts.renamedFrom,
      },
    );

  const park = async (key: string, opts: AdmitOptions & { notBeforeFrom?: () => string }) => {
    if (!services.admission) throw new Error(`ctx.admit("${key}") reached but no admission service is wired`);
    const admission = services.admission;
    await step.run(
      `admit:${key}:park`,
      async () => {
        const notBefore = opts.notBeforeFrom ? opts.notBeforeFrom() : opts.notBefore;
        await admission.park(runId, key, { notBefore });
        return notBefore ?? null;
      },
      { kind: "gate" },
    );
    const grantedFn = admission.granted;
    if (grantedFn && (await step.run(`admit:${key}:check`, () => grantedFn(runId, key), { kind: "gate" }))) return;
    await step.waitForSignal(`admit:${key}`, admitSignal(runId, key), opts.timeout ?? PARK_BACKSTOP);
  };

  /**
   * Backpressure is not failure: a usage limit (decision 22) or a quota-refused
   * sandbox (`error_quota`) parks the run through admission, giving its slot
   * back, and the step runs again under a new name once re-admitted. One
   * counter numbers every resume of the step, whichever wait preceded it, so
   * the names stay unique: `admit:<name>:usage-limit:<n>` or
   * `admit:<name>:quota:<n>`, then `<name>:resume:<n>`. Without admission
   * (evals) the result is returned as is.
   */
  const withBackpressure = async (
    name: string,
    first: AgentRecord,
    again: (resumeName: string) => Promise<AgentRecord>,
  ): Promise<AgentRecord> => {
    let record = first;
    let usageParks = 0;
    let quotaParks = 0;
    for (let n = 1; services.admission; n++) {
      if (record.stopReason === "usage_limit" && usageParks < MAX_USAGE_LIMIT_RESUMES) {
        usageParks++;
        const resetAt = record.usageLimitResetAt;
        await park(`${name}:usage-limit:${n}`, { notBeforeFrom: () => usageLimitNotBefore(resetAt, Date.now()) });
      } else if (record.stopReason === "error_quota" && quotaParks < MAX_QUOTA_RESUMES) {
        const attempt = ++quotaParks;
        log.warn("sandbox refused for quota: parking the run until capacity frees", { runId, step: name, attempt });
        await park(`${name}:quota:${n}`, { notBeforeFrom: () => quotaNotBefore(attempt, Date.now()) });
      } else {
        break;
      }
      record = await again(`${name}:resume:${n}`);
    }
    return record;
  };

  const agentStep = async <P>(
    name: string,
    opts: AgentStepOptions<P>,
    target: (env: StepEnv) => Promise<ExecTarget>,
  ): Promise<AgentResult<P>> => {
    const o = opts as AgentStepOptions<unknown>;
    // Outside any step: an undeclared asset is a bug in the workflow, so the
    // run fails at once (no retries, nothing recorded) and the same on replay.
    if (o.prompt) assertDeclaredAsset(args.declared, name, "prompt", o.prompt);
    for (const skill of o.skills ?? []) assertDeclaredAsset(args.declared, name, "skill", skill);
    const record = await withBackpressure(name, await runTurn(name, o, target), (resume) => runTurn(resume, o, target, name));
    return parseWith(record, opts.parse);
  };

  /** A {@link ScriptRef} as the executor's spec: its bytes (snapshot first), env and inputs, all strings. */
  const scriptSpec = async (name: string, ref: ScriptRef): Promise<ShellFileSpec> => {
    const source = services.scripts
      ? await services.scripts.load(runId, ref.script)
      : services.assets.loadScript
        ? services.assets.loadScript(ref.script)
        : undefined;
    if (source === undefined) throw new Error(`bash step "${name}": no script loader is wired for "${ref.script}"`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(ref.env ?? {})) if (v !== undefined) env[k] = String(v);
    const inputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(ref.files ?? {})) if (v !== undefined && v !== "") inputs[k] = v;
    return { kind: "file", name: scriptDirName(name), path: ref.script, source, env, inputs };
  };

  const bashStep = async (
    name: string,
    command: BashCommand,
    opts: BashStepOptions,
    target: (env: StepEnv) => Promise<ExecTarget>,
  ): Promise<AgentResult> => {
    // Outside any step, like an undeclared asset: a bad script env is a bug in
    // the workflow, so the run fails at once on every backend (no retries,
    // nothing recorded) rather than only when docker refuses it.
    assertScriptEnv(name, command);
    return {
      ...(await withBackpressure(name, await commandStep(name, command, opts, target), (resume) =>
        commandStep(resume, command, opts, target),
      )),
    };
  };

  const commandStep = (name: string, command: BashCommand, opts: BashStepOptions, target: (env: StepEnv) => Promise<ExecTarget>) =>
    step
      .run<AgentRecord>(
        name,
        async (env) => {
          const resolved = await resolveTarget(target(env));
          if (!("exec" in resolved)) return resolved;
          const { exec } = resolved;
          const config = stepConfig(name);
          if (opts.deferPhaseRecord) config.telemetry = { ...config.telemetry, deferPhaseRecord: true };
          if (opts.condition) config.telemetry = { ...config.telemetry, conditionCheck: true };
          const spec: CommandSpec =
            typeof command === "string"
              ? { kind: "bash", command: renderShellCommand(command, { ...input.vars, ...opts.vars } as unknown as TemplateContext) }
              : await scriptSpec(name, command);
          const result = await exec.runCommand(spec, config, {
            taskId,
            timeoutSeconds: opts.timeoutSeconds,
            signal: env.signal,
            // A loop's check writes no transcript, as the YAML `until_bash`.
            ...(opts.condition ? { writeSession: false } : {}),
            ...(opts.access ? { githubAccess: githubAccess(opts.access) } : {}),
          });
          return toRecord(result);
        },
        {
          kind: "bash",
          retry: opts.retry,
          timeoutMs: opts.timeoutSeconds ? opts.timeoutSeconds * 1000 + TURN_TIMEOUT_GRACE_MS : undefined,
          renamedFrom: opts.renamedFrom,
        },
      );

  const sessionNames = new Set<string>();

  const ctx: WorkflowContext<O> = {
    runId,
    input,
    vars: input.vars,
    options: input.options as O,
    log,
    render,
    ...(services.host ? { host: services.host } : {}),

    step: (name, fn, opts = {}) =>
      step.run(name, fn, { kind: "step", retry: opts.retry, timeoutMs: opts.timeoutMs, renamedFrom: opts.renamedFrom }),
    effect: <T extends Json = Json>(name: string, effect: string, args: Json = null, opts: StepOptions = {}) =>
      step.run<T>(
        name,
        async (env) => {
          const fn = services.effects?.[effect];
          if (!fn) throw new Error(`effect "${effect}" (step "${name}") is not wired`);
          return (await fn({ runId, input, step: name, args, signal: env.signal })) as T;
        },
        { kind: "step", retry: opts.retry, timeoutMs: opts.timeoutMs, renamedFrom: opts.renamedFrom },
      ),
    agent: (name, opts) => agentStep(name, opts, direct),
    bash: (name, command, opts = {}) => bashStep(name, command, opts, direct),
    sleep: (name, duration) => step.sleep(name, duration),
    admit: (key, opts = {}) => park(key, opts),

    async approval(gate, opts) {
      const approvals = services.approvals;
      if (!approvals) throw new Error(`approval gate "${gate}" reached but no approvals service is wired`);
      await step.run(
        `approval:${gate}:request`,
        async () => {
          const { approvalId } = await approvals.request({
            runId,
            gate,
            kind: opts.kind ?? "approve",
            summary: opts.summary,
            artifact: opts.artifact,
            ...(opts.step ? { step: opts.step } : {}),
            message: opts.message ? (approvalId) => render(opts.message!, { ...opts.vars, approvalId }) : undefined,
          });
          return approvalId;
        },
        { kind: "gate" },
      );
      // The check before parking is itself a recorded step. Read live, a
      // decision row that appeared after this gate timed out would change
      // what a replay sees.
      const decisionFn = approvals.decision;
      if (decisionFn) {
        const recorded = await step.run(
          `approval:${gate}:check`,
          async () => ((await decisionFn(runId, gate)) ?? null) as ApprovalDecision | null,
          { kind: "gate" },
        );
        if (recorded) return recorded;
      }
      const got = await step.waitForSignal<ApprovalDecision>(
        `approval:${gate}`,
        approvalSignal(runId, gate),
        opts.timeout ?? PARK_BACKSTOP,
      );
      return got?.data ?? { approved: false, reason: "approval timed out" };
    },

    async notify(name, message, vars, meta) {
      const notify = services.notify;
      if (!notify) return;
      await step.run(
        `notify:${name}`,
        async () => {
          const rendered = render(message, vars);
          if (meta) await notify(runId, rendered, { ...meta });
          else await notify(runId, rendered);
          return null;
        },
        { kind: "notify" },
      );
    },

    async parallel<I, R>(items: readonly I[], { max }: { max: number }, fn: (item: I, index: number) => Promise<R>) {
      const results = new Array<R>(items.length);
      let next = 0;
      let failed = false;
      let firstError: unknown;
      const lane = async () => {
        while (!failed && next < items.length) {
          const i = next++;
          try {
            results[i] = await fn(items[i], i);
          } catch (err) {
            if (!failed) firstError = err;
            failed = true;
          }
        }
      };
      // Lanes never reject, so this resolves only once EVERY in-flight item
      // has settled; then the first error (if any) is re-thrown.
      await Promise.all(Array.from({ length: Math.max(1, Math.min(max, items.length)) }, lane));
      if (failed) throw firstError;
      return results;
    },

    async sandboxSession(name, opts, fn) {
      if (sessionNames.has(name)) {
        throw new Error(`non-deterministic workflow: sandbox session "${name}" opened twice in one execution`);
      }
      sessionNames.add(name);
      const port = services.sessions ?? perCallSessions(services.agent);
      let opening: Promise<SandboxSessionHandle> | undefined;
      let closed = false;
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => {
        closing ??= (async () => {
          if (!opening) return;
          const handle = await opening.catch(() => undefined);
          await handle?.close().catch((err: unknown) => log.warn("sandbox session close failed", { runId, session: name, err }));
        })();
        return closing;
      };
      const open = (): Promise<SandboxSessionHandle> => {
        if (closed) return Promise.reject(new Error(`sandbox session "${name}" is closed: a step ran after its block ended`));
        if (opening) return opening;
        const attempt = (async () => {
          const config = stepConfig(name);
          if (opts.model) config.model = opts.model;
          if (opts.variant) config.variant = opts.variant;
          if (opts.unrestrictedEgress !== undefined) config.unrestrictedEgress = opts.unrestrictedEgress;
          if (opts.webSearch !== undefined) config.webSearch = opts.webSearch;
          if (opts.sandboxImage !== undefined) config.sandboxImage = opts.sandboxImage;
          log.info("opening sandbox session", { runId, session: name });
          return port.open({
            runId,
            name,
            config,
            opts: { taskId, githubAccess: opts.access ? githubAccess(opts.access) : undefined },
          });
        })();
        // A failed open is forgotten, so the next step (or the retry of this one)
        // provisions again rather than inheriting the rejection.
        opening = attempt;
        attempt.catch(() => {
          if (opening === attempt) opening = undefined;
        });
        return attempt;
      };
      const inSession = async (env: StepEnv): Promise<ExecTarget> => {
        // A cancelled run tears the sandbox down at once, not when the block settles.
        env.signal.addEventListener(
          "abort",
          () => {
            if (!isCancellation(env.signal.reason)) return;
            closed = true;
            void close();
          },
          { once: true },
        );
        const handle = await open();
        return { exec: handle, hostAgentCwd: handle.hostAgentCwd };
      };
      const session: DurableSandboxSession = {
        agent: (stepName, stepOpts) => agentStep(stepName, stepOpts, inSession),
        bash: (stepName, command, stepOpts = {}) => bashStep(stepName, command, stepOpts, inSession),
        step: (stepName, fn, stepOpts = {}) =>
          step.run(
            stepName,
            async (env) => {
              const { hostAgentCwd } = await inSession(env);
              return fn({ ...env, hostAgentCwd });
            },
            { kind: "step", retry: stepOpts.retry, timeoutMs: stepOpts.timeoutMs, renamedFrom: stepOpts.renamedFrom },
          ),
        get opened() {
          return opening !== undefined;
        },
      };
      try {
        return await fn(session);
      } finally {
        closed = true;
        await close();
      }
    },
  };
  return ctx;
}
