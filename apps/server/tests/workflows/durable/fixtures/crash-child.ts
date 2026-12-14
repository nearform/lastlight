/**
 * Child process for the `kill -9` reclaim test (crash.test.ts), run under tsx:
 *
 *   node --import tsx crash-child.ts <dbPathOrUrl> <dir> <leaseMs>
 *
 * Starts `crashy` for the pre-created `workflow_runs` row and runs the polling
 * worker. Its agent hangs in step `b`, where the parent SIGKILLs it.
 */
import { StateDb } from "../../../../src/state/db.js";
import { CRASH_RUN_ID, crashAgent, crashRuntime } from "./crash-workflow.js";

const [url, dir, leaseMs] = process.argv.slice(2) as [string, string, string];
const db = await StateDb.open(url);
const { engine, runtime } = crashRuntime(db, crashAgent(dir, "child", "b"), Number(leaseMs));
await runtime.start("crashy", { runId: CRASH_RUN_ID, vars: { owner: "o", repo: "r" } });
await engine.startWorker();
