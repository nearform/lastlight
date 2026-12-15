/**
 * The $0 both-engine smoke (#435 Phase 3, slice 1): one shipped triage case,
 * run end to end through `runInstance` on the durable engine AND the YAML one,
 * with agentic-pi's scripted model in place of a provider. Same fake GitHub,
 * same grading, same expected result: the engine is the only variable.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearScripts, registerScript } from "agentic-pi/testing";
import { bootstrapAssets } from "./bootstrap.js";
import { modelsArm } from "./arm.js";
import { runInstance } from "./run-instance.js";
import type { SweBenchInstance } from "./schema.js";

const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../datasets/triage/instances.json"), "utf8")) as SweBenchInstance[];
const inst = cases.find((c) => c.instance_id === "triage__bug-with-repro-ready")!;
const [owner, repo] = inst.repo.split("/") as [string, string];
const issue_number = inst.issue!.number;

function scriptTriage() {
  return registerScript("triage", [
    { toolCalls: [{ name: "github_get_issue", args: { owner, repo, issue_number } }] },
    { toolCalls: [{ name: "github_add_labels", args: { owner, repo, issue_number, labels: ["bug", "ready-for-agent"] } }] },
    { text: `Labelled it.\nTRIAGE_COMPLETE repo=${inst.repo} triaged=1 labelled=1 commented=0` },
  ]);
}

afterEach(() => clearScripts());

describe("one triage case on both engines ($0, scripted model)", () => {
  for (const engine of ["durable", "yaml"] as const) {
    it(`${engine}: runs the real workflow against the fake GitHub and grades it green`, async () => {
      bootstrapAssets();
      const script = scriptTriage();
      const r = await runInstance(inst, { arm: modelsArm("scripted/triage", "none"), sandbox: "none", engine });
      script.assertConsumed();
      expect(r.error).toBeUndefined();
      expect(r.workflowSucceeded).toBe(true);
      expect(r.behavioral?.ok).toBe(true);
      expect(r.phases?.map((p) => [p.phase, p.success, p.model])).toEqual([["triage", true, "scripted/triage"]]);
      // The phase window the hooks bracket: the per-phase latency instrument.
      expect(r.phases?.[0]?.durationMs).toBeGreaterThan(0);
    }, 120_000);
  }
});
