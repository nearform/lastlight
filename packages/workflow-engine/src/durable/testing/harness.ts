/**
 * Workflow unit tests on the in-memory engine (#435, decision 23).
 *
 * `ctx.agent` and `ctx.bash` are stubbed at the kernel level, by step name —
 * `agents: { architect: "STATUS: BLOCKED …" }` — so a test needs no sandbox,
 * git or database and runs in milliseconds. Stubs match a step's exact name
 * first, then `*` patterns in the order given (`"reviewer:fix:*"`).
 *
 * ```ts
 * const t = workflowTest(build, { vars: { owner: "o", repo: "r" }, agents: { architect: "STATUS: OK" } });
 * expect((await t.run()).status).toBe("parked");
 * await t.restart();                       // replay from the top: nothing re-executes
 * expect((await t.approve("post_architect")).status).toBe("completed");
 * ```
 */

import type { AgentRunOpts } from "../../ports/ports.js";
import type { CommandSpec, ExecutionResult, ExecutorConfig } from "../../core/types.js";
import {
  createWorkflowContext,
  type ApprovalDecision,
  type ApprovalRequest,
  type NotifyMeta,
  type WorkflowServices,
} from "../context.js";
import { resolveWorkflowOptions, type OptionsSchema, type WorkflowDefinition, type WorkflowOutcome } from "../define.js";
import { admitSignal, approvalSignal, parseDuration, type Json } from "../step.js";
import { MemoryDurableEngine, type RunSnapshot, type WorkflowFn } from "./memory-engine.js";

/** What a stub sees. */
export interface StubCall {
  step: string;
  /**
   * The rendered prompt (agent) or command (bash). A script step reads
   * `script <name>`, then one `NAME=value` line per env var and one
   * `NAME=<file, N chars>` line per input file, each sorted.
   */
  text: string;
  config: ExecutorConfig;
  opts: AgentRunOpts;
  /** 1-based: how many times this stub has been called. */
  call: number;
}

/**
 * A stubbed step's response: output text (a successful turn), a partial
 * result, an `Error` (thrown: an infra failure the retry policy sees), or a
 * function of the call. An array answers successive calls in turn, its last
 * entry repeating.
 */
export type StubResponse = string | Partial<ExecutionResult> | Error;
export type StepStub = StubResponse | ((call: StubCall) => StubResponse | Promise<StubResponse>);

export interface WorkflowTestOptions {
  runId?: string;
  vars?: Record<string, Json>;
  /** Option layers over the schema defaults, lowest precedence first (or one object). */
  options?: unknown;
  agents?: Record<string, StepStub | StepStub[]>;
  bash?: Record<string, StepStub | StepStub[]>;
  /** Prompt templates by path. Unlisted paths render as the path itself. */
  prompts?: Record<string, string>;
  /** Script sources by logical name. Unlisted names load as `# <name>`. */
  scripts?: Record<string, string>;
  /** Override or add services (sessions, middleware, retry caps, …). */
  services?: Partial<WorkflowServices>;
  /** Simulate a crash right after this step records its result; `restart()` resumes. */
  crashAfter?: string;
  /** Every `ctx.sandboxSession`'s `hostAgentCwd` (a temp dir holding the files a session step reads). */
  sessionCwd?: string;
}

export interface CallRecord {
  kind: "agent" | "bash";
  step: string;
  text: string;
  config: ExecutorConfig;
}

export interface WorkflowTestResult extends RunSnapshot {
  outcome?: WorkflowOutcome;
}

export interface WorkflowTest {
  readonly engine: MemoryDurableEngine;
  readonly runId: string;
  /** Every agent and bash call that actually executed, in order. */
  readonly calls: CallRecord[];
  readonly notifications: string[];
  /** Every notify, with the meta it carried (`notifications` is the text alone). */
  readonly notifyCalls: Array<{ message: string; meta?: NotifyMeta }>;
  readonly approvalRequests: ApprovalRequest[];
  /** Admission parks, as `{ key, notBefore }`. */
  readonly parks: Array<{ key: string; notBefore?: string }>;
  /** Every sandbox session provisioned (by block name), in order: a replay that provisions nothing adds none. */
  readonly sessions: string[];
  /** Names of steps that executed (not replayed) and completed, in order. */
  executed(): string[];
  /** Start the run; resolves when it parks or finishes. */
  run(): Promise<WorkflowTestResult>;
  /** Re-execute from the top, as after a crash or redeploy. On a completed run, asserts nothing re-executes. */
  restart(): Promise<WorkflowTestResult>;
  approve(gate: string, extra?: Partial<ApprovalDecision>): Promise<WorkflowTestResult>;
  reject(gate: string, reason?: string): Promise<WorkflowTestResult>;
  /** Answer a `kind: "reply"` gate (`extra`: who answered and when, as the app records them). */
  reply(gate: string, text: string, extra?: Pick<ApprovalDecision, "by" | "at">): Promise<WorkflowTestResult>;
  /** Re-admit a run parked by `ctx.admit(key)` (or a usage limit). */
  admit(key: string): Promise<WorkflowTestResult>;
  /** Move the fake clock ("10m", "3d", or ms). */
  elapse(duration: string | number): Promise<WorkflowTestResult>;
  cancel(): Promise<WorkflowTestResult>;
  /** Shortcut: the run's current state. */
  state(): WorkflowTestResult;
}

const toRegex = (pattern: string) =>
  new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

function stubTable(stubs: Record<string, StepStub | StepStub[]> = {}) {
  const entries = Object.entries(stubs).map(([key, value]) => ({
    key,
    re: key.includes("*") ? toRegex(key) : undefined,
    responses: Array.isArray(value) ? value : [value],
    calls: 0,
  }));
  return (step: string) => entries.find((e) => e.key === step) ?? entries.find((e) => e.re?.test(step));
}

async function respond(stub: StepStub, call: StubCall): Promise<ExecutionResult> {
  const r = typeof stub === "function" ? await stub(call) : stub;
  if (r instanceof Error) throw r;
  const partial: Partial<ExecutionResult> = typeof r === "string" ? { output: r } : r;
  return { success: true, output: "", turns: 1, durationMs: 0, ...partial };
}

/** What a stub sees as a command's text ({@link StubCall.text}). */
function commandText(spec: CommandSpec): string {
  if (spec.kind === "bash") return spec.command;
  if (spec.kind !== "file") return JSON.stringify(spec);
  const sorted = (r: Record<string, string> = {}) => Object.entries(r).sort(([a], [b]) => a.localeCompare(b));
  return [
    `script ${spec.path}`,
    ...sorted(spec.env).map(([k, v]) => `${k}=${v}`),
    ...sorted(spec.inputs).map(([k, v]) => `${k}=<file, ${v.length} chars>`),
  ].join("\n");
}

export function workflowTest<S extends OptionsSchema>(
  def: WorkflowDefinition<S>,
  opts: WorkflowTestOptions = {},
): WorkflowTest {
  const engine = new MemoryDurableEngine();
  const runId = opts.runId ?? `test-${def.name}`;
  const layers = opts.options === undefined ? [] : Array.isArray(opts.options) ? opts.options : [opts.options];
  const input = { vars: opts.vars ?? {}, options: resolveWorkflowOptions(def, layers) as Record<string, Json> };

  const calls: CallRecord[] = [];
  const notifications: string[] = [];
  const notifyCalls: Array<{ message: string; meta?: NotifyMeta }> = [];
  const approvalRequests: ApprovalRequest[] = [];
  const sessions: string[] = [];
  const parks: Array<{ key: string; notBefore?: string }> = [];
  const decisions = new Map<string, ApprovalDecision>();
  const granted = new Set<string>();
  const agentStub = stubTable(opts.agents);
  const bashStub = stubTable(opts.bash);

  const stubbed = (kind: "agent" | "bash", find: ReturnType<typeof stubTable>) =>
    async (text: string, config: ExecutorConfig, runOpts: AgentRunOpts): Promise<ExecutionResult> => {
      const step = config.telemetry?.phaseName ?? "";
      const entry = find(step);
      if (!entry) throw new Error(`no ${kind} stub for step "${step}" (add it to \`${kind === "agent" ? "agents" : "bash"}\`)`);
      entry.calls++;
      calls.push({ kind, step, text, config });
      const stub = entry.responses[Math.min(entry.calls, entry.responses.length) - 1];
      return respond(stub, { step, text, config, opts: runOpts, call: entry.calls });
    };
  const runAgent = stubbed("agent", agentStub);
  const runBash = stubbed("bash", bashStub);

  const services: WorkflowServices = {
    agent: {
      runAgent: (prompt, config, o) => runAgent(prompt, config, o),
      runCommand: (spec: CommandSpec, config, o) =>
        runBash(commandText(spec), config, o),
    },
    assets: {
      loadPromptTemplate: (path) => opts.prompts?.[path] ?? path,
      resolveSkillPaths: (names) => names.map((n) => `/skills/${n}`),
      loadScript: (name) => opts.scripts?.[name] ?? `# ${name}`,
    },
    baseConfig: () => ({}),
    approvals: {
      async request(req) {
        approvalRequests.push(req);
        return { approvalId: `approval-${approvalRequests.length}` };
      },
      async decision(_runId, gate) {
        return decisions.get(gate) ?? null;
      },
    },
    admission: {
      async park(_runId, key, { notBefore }) {
        parks.push(notBefore ? { key, notBefore } : { key });
      },
      async granted(_runId, key) {
        return granted.has(key);
      },
    },
    async notify(_runId, message, meta) {
      notifications.push(message);
      notifyCalls.push(meta ? { message, meta } : { message });
    },
    // A session is the stubs, with `sessionCwd` as its workspace.
    sessions: {
      async open(req) {
        sessions.push(req.name);
        return {
          ...(opts.sessionCwd ? { hostAgentCwd: opts.sessionCwd } : {}),
          runAgent: (prompt, config, o) => runAgent(prompt, config, o),
          runCommand: (spec: CommandSpec, config, o) => runBash(commandText(spec), config, o),
          close: async () => {},
        };
      },
    },
    // A host with no docker: override with `services.host` to exercise a gate.
    host: { sandbox: "none", qaImageAvailable: () => false },
    ...opts.services,
  };

  const fn: WorkflowFn = (step) => def.run(
      createWorkflowContext({
        step,
        services,
        runId,
        input,
        ...(def.assets ? { declared: { workflow: def.name, assets: def.assets } } : {}),
      }) as never,
    );
  const result = (s: RunSnapshot): WorkflowTestResult =>
    s.status === "completed" ? { ...s, outcome: s.output as WorkflowOutcome } : s;
  const decide = async (gate: string, decision: ApprovalDecision) => {
    decisions.set(gate, decision);
    await engine.signal(approvalSignal(runId, gate), decision as unknown as Json);
    return result(engine.snapshot(runId));
  };

  return {
    engine,
    runId,
    calls,
    notifications,
    notifyCalls,
    approvalRequests,
    parks,
    sessions,
    executed: () => engine.attempts.filter((a) => a.runId === runId && a.outcome === "completed").map((a) => a.name),
    run: async () => result(await engine.start(runId, fn, { crashAfter: opts.crashAfter })),
    restart: async () => result(await engine.replay(runId)),
    approve: (gate, extra = {}) => decide(gate, { approved: true, ...extra }),
    reject: (gate, reason = "rejected") => decide(gate, { approved: false, reason }),
    reply: (gate, text, extra = {}) => decide(gate, { approved: true, reply: text, ...extra }),
    async admit(key) {
      granted.add(key);
      await engine.signal(admitSignal(runId, key));
      return result(engine.snapshot(runId));
    },
    async elapse(duration) {
      await engine.elapse(typeof duration === "number" ? duration : parseDuration(duration));
      return result(engine.snapshot(runId));
    },
    cancel: async () => result(await engine.cancel(runId)),
    state: () => result(engine.snapshot(runId)),
  };
}
