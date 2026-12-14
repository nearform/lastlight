/**
 * Child process for the `kill -9` reclaim tests (crash.test.ts), run under tsx:
 *
 *   node --import tsx crash-child.ts <dbPathOrUrl> <dir> <leaseMs> [steps|session]
 *
 * `steps` (default) starts `crashy`, whose agent hangs in step `b`; `session`
 * starts `session-crashy`, whose sandbox session's turn `b` hangs. Either way
 * the polling worker runs until the parent SIGKILLs this process.
 */
import { StateDb } from "../../../../src/state/db.js";
import { CRASH_RUN_ID, crashAgent, crashRuntime, crashSandboxes, sessionCrashRuntime } from "./crash-workflow.js";

const [url, dir, leaseMs, mode = "steps"] = process.argv.slice(2) as [string, string, string, string?];
const db = await StateDb.open(url);
if (mode === "session") {
  const { engine, runtime } = sessionCrashRuntime(db, crashSandboxes(dir, "child", "b"), dir, Number(leaseMs));
  await runtime.start("session-crashy", { runId: CRASH_RUN_ID, vars: { owner: "o", repo: "r" } });
  await engine.startWorker();
} else {
  const { engine, runtime } = crashRuntime(db, crashAgent(dir, "child", "b"), Number(leaseMs));
  await runtime.start("crashy", { runId: CRASH_RUN_ID, vars: { owner: "o", repo: "r" } });
  await engine.startWorker();
}
