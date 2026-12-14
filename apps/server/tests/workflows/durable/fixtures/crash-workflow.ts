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
