/**
 * The PR run lock queues instead of dropping (#435 Phase 6, slice 2f).
 *
 * Two PR-scoped fixture workflows both react to `pull_request.opened`. Every
 * matching workflow runs (slice 2e), but never two on one PR at once: the
 * second waits in admission until the first has finished, including while the
 * first is PARKED at an approval gate (a paused run still owns the PR's
 * workspace). Each workflow parks at a gate, so whichever is admitted first is
 * paused while the other must stay queued.
 *
 * Overlap is detected by the workflows themselves rather than by timing: each
 * step body throws if the other workflow is inside its own span, so a run
 * admitted early fails (and the test with it) instead of racing a poll.
 *
 * Then the dedupe: the same `pr.opened` delivered again while one run is
 * parked and the other waits is a duplicate of both, and creates nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, type WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { startHarness, type Harness } from "./harness.js";
import { pullRequest } from "./payloads.js";

const PR = 5;
const NAMES = ["lock-alpha", "lock-beta"] as const;

/** Which fixture is inside its span (between `enter` and `leave`). */
const inside = new Set<string>();
/** The order spans were entered and left, for the report on failure. */
const spans: string[] = [];

function lockFixture(name: string): WorkflowDefinition {
  return defineWorkflow({
    name,
    version: "1",
    options: z.object({}),
    policy: { gitAccess: "read", workspace: "per-run", prScoped: true },
    on: [{ event: "pr.opened" }],
    async run(ctx) {
      await ctx.step(`${name}:enter`, async () => {
        const other = [...inside].filter((n) => n !== name);
        if (other.length) throw new Error(`${name} started while ${other.join(", ")} held the PR`);
        inside.add(name);
        spans.push(`enter ${name}`);
        return true;
      });
      const d = await ctx.approval("go", { summary: `Let ${name} finish?`, message: `${name} is parked: {{approvalId}}` });
      await ctx.step(`${name}:leave`, async () => {
        const other = [...inside].filter((n) => n !== name);
        if (other.length) throw new Error(`${name} finished while ${other.join(", ")} held the PR`);
        inside.delete(name);
        spans.push(`leave ${name}`);
        return true;
      });
      return { success: d.approved, summary: `${name} done` };
    },
  });
}

describe("e2e: the PR run lock queues a second workflow behind the first", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "pr-lock-queue",
      github: {
        pulls: [
          {
            number: PR,
            title: "Touch the PR twice",
            body: "Two workflows react to this.",
            base_ref: "main",
            head_ref: "feature/twice",
            base_commit: "0000000",
            head_commit: "0000000",
            user: "contributor",
          },
        ],
      },
      durableWorkflows: NAMES.map(lockFixture),
      // Only the fixtures run: pr-review also reacts to pr.opened, and its
      // gate skips it under `on-request`.
      config: { review: { trigger: "on-request" } },
    });
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
  });

  const fixtureRuns = async () => (await h.runs()).filter((r) => (NAMES as readonly string[]).includes(r.workflowName));

  async function approveParked(exclude: Set<string>): Promise<string> {
    const parked = await h.waitForRun(
      (runs) => runs.find((r) => (NAMES as readonly string[]).includes(r.workflowName) && r.status === "paused" && !exclude.has(r.id)),
      { label: "a fixture to park at its gate" },
    );
    // The other fixture is not running or parked beside it.
    const others = (await fixtureRuns()).filter((r) => r.id !== parked.id);
    for (const o of others) expect(["queued", "succeeded"]).toContain(o.status);
    let approvalId: string | undefined;
    for (const deadline = Date.now() + 60_000; !approvalId; ) {
      approvalId = (await h.admin.approvals()).find((a) => a.workflowRunId === parked.id && a.status === "pending")?.id;
      if (!approvalId && Date.now() > deadline) throw new Error(`no pending approval for ${parked.workflowName}`);
      if (!approvalId) await new Promise((r) => setTimeout(r, 50));
    }
    await h.admin.respond(approvalId, "approved");
    return parked.id;
  }

  it("runs both workflows matching one pr.opened, one after the other, and drops a redelivery", async () => {
    const pr = {
      number: PR,
      title: "Touch the PR twice",
      body: "Two workflows react to this.",
      headRef: "feature/twice",
      headSha: "0000000",
      baseSha: "0000000",
    };
    await h.deliverWebhook("pull_request", pullRequest({ owner: h.owner, repo: h.repo }, "opened", pr));

    // Both runs exist: the one admitted first is parked, the other waits.
    const both = await h.waitForRun(
      (runs) => {
        const mine = runs.filter((r) => (NAMES as readonly string[]).includes(r.workflowName));
        return mine.length === 2 && mine.some((r) => r.status === "paused") ? mine[0] : undefined;
      },
      { label: "both fixtures queued, one parked" },
    );
    expect(both).toBeDefined();
    const statuses = (await fixtureRuns()).map((r) => r.status).sort();
    expect(statuses).toEqual(["paused", "queued"]);
    // Each row records that it was dispatched PR-scoped: admission's holder
    // test reads the mark, so a holder whose workflow is later disabled or
    // removed still holds the PR.
    for (const r of await fixtureRuns()) expect((r.context as { prScoped?: unknown }).prScoped).toBe(true);

    // A redelivery while one is parked and the other waits: a duplicate of both.
    const dispatchesBefore = h.dispatches.length;
    await h.deliverWebhook("pull_request", pullRequest({ owner: h.owner, repo: h.repo }, "opened", pr));
    await h.waitForRun((runs) => (h.dispatches.length > dispatchesBefore ? runs[0] : undefined), {
      label: "the redelivery to be dispatched",
    });

    const done = new Set<string>();
    done.add(await approveParked(done));
    done.add(await approveParked(done));

    await h.waitForRun(
      (runs) => {
        const mine = runs.filter((r) => (NAMES as readonly string[]).includes(r.workflowName));
        return mine.length >= 2 && mine.every((r) => r.status === "succeeded" || r.status === "failed") ? mine[0] : undefined;
      },
      { label: "both fixtures to finish" },
    );

    const runs = await fixtureRuns();
    expect(runs.map((r) => [r.workflowName, r.status]).sort()).toEqual([
      ["lock-alpha", "succeeded"],
      ["lock-beta", "succeeded"],
    ]);
    // Strictly one after the other.
    expect(spans).toHaveLength(4);
    expect(spans[0]!.split(" ")[1]).toBe(spans[1]!.split(" ")[1]);
    expect(spans[2]!.split(" ")[1]).toBe(spans[3]!.split(" ")[1]);
    expect(spans[0]!.startsWith("enter") && spans[1]!.startsWith("leave")).toBe(true);
  }, 180_000);
});
