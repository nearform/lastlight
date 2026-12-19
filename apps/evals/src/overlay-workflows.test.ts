/**
 * An evals workspace's own workflows (#435 Phase 6, slice 5), $0: a workspace
 * holding a fork of `issue-triage` (what `lastlight fork issue-triage` writes,
 * plus an operator edit) and an added workflow, each run end to end through
 * `runInstance` → `runDurableWorkflow` with agentic-pi's scripted model.
 *
 * Asserts the workspace's code ran in place of the built-in, the workspace
 * `config.yaml`'s `workflows.<name>:` block reached the added workflow, and
 * each result is stamped with the workflow's version and source hash.
 *
 * Under vitest, vite (not core's module hooks) resolves the workspace files'
 * bare imports, from this package: hence `zod` as a devDependency here. The
 * Node path (`lastlight-evals` from dist, or `tsx`), where core's hooks resolve
 * them against core, is core's `tests/workflows/overlay/hooks.test.ts`.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clearScripts, registerScript } from "agentic-pi/testing";
import { overlaySourceHash } from "lastlight-shared/overlay-workflow-files";
import { bootstrapAssets, resolveCoreRoot } from "./bootstrap.js";
import { modelsArm } from "./arm.js";
import { runInstance } from "./run-instance.js";
import type { SweBenchInstance } from "./schema.js";

const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../datasets/triage/instances.json"), "utf8")) as SweBenchInstance[];
const inst = cases.find((c) => c.instance_id === "triage__bug-with-repro-ready")!;
const [owner, repo] = inst.repo.split("/") as [string, string];
const issue_number = inst.issue!.number;

/** `lastlight fork issue-triage`'s output (the shipped snapshot, version bumped, forkedFrom added), then an edit. */
function triageFork(): string {
  const source = readFileSync(join(resolveCoreRoot(), "workflow-sources", "issue-triage@1.ts"), "utf8");
  expect(source).toContain('version: "1",');
  return source
    .replace('version: "1",', 'version: "1-fork.1",\n  forkedFrom: { workflow: "issue-triage", version: "1" },')
    .replace("summary: `Triaged:", "summary: `Fork triaged:");
}

/** A workflow no built-in has, with one option the workspace config overrides. */
const ADDED = `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
export const definition = defineWorkflow({
  name: "triage-digest",
  version: "2",
  options: z.object({ heading: z.string().default("Digest") }),
  policy: { gitAccess: "read", workspace: "per-run" },
  assets: { prompts: [], skills: ["issue-triage"] },
  async run(ctx) {
    const r = await ctx.agent("digest", { skills: ["issue-triage"], context: ["owner", "repo", "issueNumber"] });
    return { success: r.success, summary: ctx.options.heading + ": " + r.output };
  },
});
`;

const root = mkdtempSync(join(tmpdir(), "lastlight-evals-overlay-wf-"));
const files: Record<string, string> = {
  "config.yaml": "workflows:\n  triage-digest:\n    heading: Weekly\n",
  "workflows/issue-triage.ts": "",
  "workflows/triage-digest.ts": ADDED,
};

afterEach(() => clearScripts());
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("an evals workspace's forked and added workflows ($0, scripted model)", () => {
  files["workflows/issue-triage.ts"] = triageFork();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  it("runs the fork in place of the built-in and stamps its version + source hash", async () => {
    bootstrapAssets({ overlayDir: root });
    const script = registerScript("triage", [
      { toolCalls: [{ name: "github_get_issue", args: { owner, repo, issue_number } }] },
      // The turn's token only reads: it decides, and the harness applies the labels.
      { text: `\`\`\`issue-actions\nadd-label: bug\nadd-label: ready-for-agent\n\`\`\`\nTRIAGE_COMPLETE repo=${inst.repo} triaged=1 labelled=1 commented=0` },
    ]);
    const r = await runInstance(inst, { arm: modelsArm("scripted/triage", "none", root), sandbox: "none" });
    expect(r.error).toBeUndefined();
    script.assertConsumed();
    expect(r.workflowSucceeded).toBe(true);
    expect(r.behavioral?.ok).toBe(true);
    expect(r.workflowStamp).toEqual({
      name: "issue-triage",
      version: "1-fork.1",
      origin: "overlay",
      hash: overlaySourceHash(join(root, "workflows", "issue-triage.ts")),
      forkedFrom: { workflow: "issue-triage", version: "1" },
    });
  }, 120_000);

  it("runs an added workflow with the workspace's workflows.<name> option", async () => {
    bootstrapAssets({ overlayDir: root });
    const script = registerScript("digest", [{ text: "three open bugs" }]);
    const r = await runInstance(
      { ...inst, workflow: "triage-digest" },
      { arm: modelsArm("scripted/digest", "none", root), sandbox: "none" },
    );
    expect(r.error).toBeUndefined();
    script.assertConsumed();
    expect(r.workflowSucceeded).toBe(true);
    expect(r.phases?.map((p) => [p.phase, p.success, p.model])).toEqual([["digest", true, "scripted/digest"]]);
    expect(r.workflowStamp).toEqual({
      name: "triage-digest",
      version: "2",
      origin: "overlay",
      hash: overlaySourceHash(join(root, "workflows", "triage-digest.ts")),
    });
  }, 120_000);

  it("stamps a built-in when the arm's workspace has no file of its name", async () => {
    bootstrapAssets();
    const script = registerScript("triage", [{ text: `TRIAGE_COMPLETE repo=${inst.repo} triaged=1 labelled=0 commented=0` }]);
    const r = await runInstance(inst, { arm: modelsArm("scripted/triage", "none"), sandbox: "none" });
    script.assertConsumed();
    expect(r.workflowStamp).toMatchObject({ name: "issue-triage", version: "1", origin: "built-in", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  }, 120_000);
});
