// Fixture for tests/workflows/durable/lint.test.ts: every marked line must be reported.
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { WorkflowContext } from "lastlight-workflow-engine/durable";

export async function bad(ctx: WorkflowContext, items: string[]) {
  try { // EXPECT no-catch-step
    await ctx.agent("architect", { prompt: "p" });
  } catch {
    // swallowed
  }
  await ctx.bash("check", "true").catch(() => null); // EXPECT no-catch-step
  await ctx.step("x", async () => 1).then(() => 1, () => 0); // EXPECT no-catch-step
  await Promise.allSettled(items.map((i) => ctx.step(`item:${i}`, async () => i))); // EXPECT no-catch-step
  await ctx.sandboxSession("box", {}, async (s) => {
    try { // EXPECT no-catch-step
      await s.agent("inside", { prompt: "p" });
    } catch {
      // swallowed
    }
  });

  await ctx.step(`at:${Date.now()}`, async () => 1); // EXPECT deterministic-step-name
  await ctx.notify(`n:${Math.random()}`, "m"); // EXPECT deterministic-step-name
  await ctx.sleep(`s:${randomUUID()}`, "1m"); // EXPECT deterministic-step-name
  await ctx.approval(`g:${new Date().toISOString()}`, { summary: "s" }); // EXPECT deterministic-step-name

  await ctx.step("fetch", async () => (await fetch("https://example.com")).status); // EXPECT abort-signal
  await ctx.step("spawn", async (_env) => { // EXPECT abort-signal
    spawn("sleep", ["100"]);
    return null;
  });
}
