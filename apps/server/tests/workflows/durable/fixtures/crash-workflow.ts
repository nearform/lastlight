/**
 * The workflow and fake agent the `kill -9` reclaim test (crash.test.ts) and
 * its child process (crash-child.ts) share. Three agent steps, `a` → `b` → `c`;
 * every call is appended to `<dir>/calls.log` as `<role> <step>`. The child's
 * agent hangs in `b` (a long agent turn), so the parent can SIGKILL it there.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AgentPort, ExecutionResult } from "lastlight-workflow-engine";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { registerRunEngine, type StateDb } from "../../../../src/state/db.js";
import { OpenWorkflowEngine } from "../../../../src/workflows/durable/engine/index.js";
import { DurableRuntime } from "../../../../src/workflows/durable/runtime.js";
import { createWorkflowServices } from "../../../../src/workflows/durable/services.js";
import { FakeSandbox, type SandboxFactory } from "../../../../src/sandbox/sandbox.js";

export const CRASH_RUN_ID = "wr-crash";
export const CRASH_TRIGGER = "o/r#9";

export const crashy = defineWorkflow({
  name: "crashy",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    for (const step of ["a", "b", "c"]) await ctx.agent(step, { prompt: `${step}.md` });
    return { success: true, summary: "done" };
  },
});

/** Two turns in parallel inside ONE sandbox session (pr-review's site fan-out shape). */
export const sessionCrashy = defineWorkflow({
  name: "session-crashy",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    await ctx.sandboxSession("box", {}, (s) =>
      ctx.parallel(["a", "b"], { max: 2 }, (site) => s.agent(`site-${site}`, { prompt: `site-${site}.md` })),
    );
    return { success: true, summary: "done" };
  },
});

/**
 * A sandbox factory whose sandboxes log `<role> open` per provision and
 * `<role> agent <site>` per turn to `<dir>/calls.log`; the turn for `hangOn`
 * never returns.
 */
export function crashSandboxes(dir: string, role: string, hangOn?: string): SandboxFactory {
  const log = (line: string) => appendFileSync(join(dir, "calls.log"), `${role} ${line}\n`);
  return (backend, opts) => {
    const fake = new FakeSandbox({
      events: [
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
        { type: "agent_end", messages: [] },
      ],
    });
    const provision = fake.provision.bind(fake);
    fake.provision = async (pre) => (log("open"), provision(pre));
    const runAgent = fake.runAgent.bind(fake);
    fake.runAgent = async (taskId, prompt, o, onEvent) => {
      const site = /site-(\w)/.exec(prompt)?.[1] ?? "?";
      log(`agent ${site}`);
      if (site === hangOn) await new Promise(() => {});
      return runAgent(taskId, prompt, o, onEvent);
    };
    return fake.asFactory()(backend, opts);
  };
}

/** A runtime over `db` running `session-crashy` on `sandboxFactory`. */
export function sessionCrashRuntime(db: StateDb, sandboxFactory: SandboxFactory, stateDir: string, leaseDurationMs: number) {
  registerRunEngine("durable");
  const engine = new OpenWorkflowEngine(db, { leaseDurationMs, cancelPollMs: 100 });
  const runtime = new DurableRuntime(
    engine,
    (def, run) =>
      createWorkflowServices(
        {
          def,
          config: { sandbox: "none", stateDir, sessionsDir: join(stateDir, "sessions") },
          assets: { loadPromptTemplate: (p) => `PROMPT:${p}`, resolveSkillPaths: () => [] },
          sandboxFactory,
          store: db,
        },
        run,
      ),
    { store: db },
  );
  runtime.register(sessionCrashy);
  return { engine, runtime };
}

export function crashAgent(dir: string, role: string, hangIn?: string): AgentPort {
  const reply = async (step: string, onSessionId?: (id: string, path?: string) => void): Promise<ExecutionResult> => {
    appendFileSync(join(dir, "calls.log"), `${role} ${step}\n`);
    onSessionId?.(`${role}-${step}`, `proj/${role}-${step}.jsonl`);
    if (step === hangIn) await new Promise(() => {});
    return { success: true, output: `${step} by ${role}`, turns: 1, durationMs: 1 };
  };
  return {
    runAgent: (prompt, _c, o) => reply(prompt.replace(/^PROMPT:/, "").replace(/\.md$/, ""), o.onSessionId),
    runCommand: (_s, _c, o) => reply("bash", o.onSessionId),
  };
}

/** A runtime over `db` running `crashy` with the crash agent. */
export function crashRuntime(db: StateDb, agent: AgentPort, leaseDurationMs: number) {
  registerRunEngine("durable");
  const engine = new OpenWorkflowEngine(db, { leaseDurationMs, cancelPollMs: 100 });
  const runtime = new DurableRuntime(
    engine,
    (def, run) =>
      createWorkflowServices(
        {
          def,
          config: { sandbox: "none" } as never,
          assets: { loadPromptTemplate: (p) => `PROMPT:${p}`, resolveSkillPaths: () => [] },
          agent,
          store: db,
        },
        run,
      ),
    { store: db },
  );
  runtime.register(crashy);
  return { engine, runtime };
}
