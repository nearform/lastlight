/**
 * Overlay TypeScript workflows, end to end (#435 Phase 6, slice 3; the full
 * scenarios are slice 6). The harness's overlay ships two files in
 * `workflows/`, loaded by the real boot exactly as `instance/workflows/*.ts`:
 *
 * - `issue-triage.ts` replaces the built-in of that name (its own version, no
 *   guard on `issue.opened`, no agent turn);
 * - `issue-greeter.ts` is a new workflow reacting to `issue.opened` through
 *   its `on:`, reading an option set by the operator's `workflows.issue-greeter`
 *   block and a relative import from `workflows/lib/`.
 *
 * One `issues.opened` runs both (every matching workflow runs), and the
 * built-in triage never runs: no classifier call, no agent turn. No history
 * file: the scenario's baseline is these assertions.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHarness, type Harness } from "./harness.js";
import { issueOpened } from "./payloads.js";

const ISSUE = { number: 11, title: "Overlay workflows", body: "Both overlay workflows react to this." };

const FORKED_TRIAGE = `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";

export const definition = defineWorkflow({
  name: "issue-triage",
  version: "1-fork.1",
  forkedFrom: { workflow: "issue-triage", version: "1" },
  options: z.object({}),
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  on: [{ event: "issue.opened" }],
  async run(ctx) {
    await ctx.notify("forked", "The overlay's triage ran on #{{issueNumber}}.");
    return { success: true, summary: "forked triage" };
  },
});
`;

const GREETER = `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
import { sign } from "./lib/sign.js";

export const definition = defineWorkflow({
  name: "issue-greeter",
  version: "1",
  options: z.object({ greeting: z.string().default("Hello") }),
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  on: [{ event: "issue.opened" }],
  async run(ctx) {
    await ctx.notify("greet", "{{greeting}} from the overlay {{signature}}", {
      greeting: ctx.options.greeting,
      signature: sign(),
    });
    return { success: true, summary: "greeted" };
  },
});
`;

describe("e2e: overlay TypeScript workflows", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "overlay-workflows",
      github: { issues: [ISSUE] },
      // `answer` also reacts to issue.opened (guarded by the classifier): off, so
      // no classifier call is expected at all.
      config: { disabled: { workflows: ["answer"] }, workflows: { "issue-greeter": { greeting: "Howdy" } } },
      overlayFiles: {
        "workflows/issue-triage.ts": FORKED_TRIAGE,
        "workflows/issue-greeter.ts": GREETER,
        "workflows/lib/sign.ts": `export const sign = (): string => "(signed)";\n`,
      },
    });
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("an added workflow routes by its on: and a replacement runs instead of the built-in", async () => {
    const res = await h.deliverWebhook("issues", issueOpened({ owner: h.owner, repo: h.repo }, ISSUE));
    expect(res.status).toBe(202);

    const done = (r: { status: string }) => ["succeeded", "failed"].includes(r.status);
    const greeter = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "issue-greeter" && done(r)), {
      label: "issue-greeter to finish",
    });
    const triage = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "issue-triage" && done(r)), {
      label: "the forked issue-triage to finish",
    });
    expect(greeter.status, JSON.stringify(greeter.context)).toBe("succeeded");
    expect(triage.status, JSON.stringify(triage.context)).toBe("succeeded");

    const comments = h.github.commentsOn(ISSUE.number);
    // The operator's workflows.issue-greeter block reached the frozen options.
    expect(comments).toContain("Howdy from the overlay (signed)");
    expect(comments).toContain(`The overlay's triage ran on #${ISSUE.number}.`);
    // The built-in triage never ran: its issueIsWork guard would have asked the classifier.
    expect(h.helperLlmCalls.some((c) => c.model === "classifier")).toBe(false);
    expect((await h.runs()).filter((r) => r.workflowName === "issue-triage")).toHaveLength(1);
  });
});
