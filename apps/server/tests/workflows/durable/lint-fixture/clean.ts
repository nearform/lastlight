// Fixture for tests/workflows/durable/lint.test.ts: nothing here may be reported.
import { spawn } from "node:child_process";
import type { WorkflowContext } from "lastlight-workflow-engine/durable";

export async function good(ctx: WorkflowContext, items: string[], other: { step(n: string): Promise<void> }) {
  // A failed turn is a value; branching on it is fine.
  const r = await ctx.agent("architect", { prompt: "p" });
  if (!r.success) return;
  // try … finally (cleanup) is fine.
  try {
    await ctx.step("a", async () => 1);
  } finally {
    // cleanup
  }
  // A try/catch INSIDE a step body is the step's own business.
  await ctx.step("b", async () => {
    try {
      return JSON.parse("{}") as Record<string, never>;
    } catch {
      return null;
    }
  });
  // Names from input and iteration are deterministic.
  await ctx.parallel(items, { max: 2 }, (i) => ctx.step(`item:${i}`, async () => i));
  // Long-running work that honours its signal.
  await ctx.step("fetch", async ({ signal }) => (await fetch("https://example.com", { signal })).status);
  await ctx.step("spawn", async (env) => {
    spawn("sleep", ["1"], { signal: env.signal });
    return null;
  });
  // Not the kernel: an unrelated object with a `step` method.
  try {
    await other.step(`x:${Date.now()}`);
  } catch {
    // fine
  }
  // durable-lint-allow no-catch-step: fixture for the escape hatch
  try {
    await ctx.notify("n", "m");
  } catch {
    // allowed deliberately
  }
}
