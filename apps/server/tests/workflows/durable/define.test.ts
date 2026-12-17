import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  WorkflowOptionsError,
  defineWorkflow,
  mergeOptionLayers,
  resolveWorkflowOptions,
} from "lastlight-workflow-engine/durable";

const options = z.object({
  models: z.object({ architect: z.string().default("m-default"), reviewer: z.string().default("r-default") }).prefault({}),
  maxCycles: z.number().int().min(0).default(2),
  analysis: z.boolean().default(false),
  labels: z.array(z.string()).default(["a"]),
});

const wf = defineWorkflow({
  name: "sample",
  version: "1",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  run: async (ctx) => ({ success: true, summary: ctx.options.models.architect }),
});

describe("defineWorkflow", () => {
  it("rejects a name that is not kebab-case", () => {
    expect(() => defineWorkflow({ ...wf, name: "Bad_Name" })).toThrow(/invalid workflow name/);
  });

  it("rejects an options schema with a required key: every option needs a default", () => {
    expect(() =>
      defineWorkflow({
        name: "needs-token",
        version: "1",
        options: z.object({ token: z.string() }),
        policy: { gitAccess: "read", workspace: "per-run" },
        run: async () => ({ success: true, summary: "" }),
      }),
    ).toThrow(/needs a default/);
  });

  it("rejects an asset declared twice", () => {
    expect(() => defineWorkflow({ ...wf, assets: { prompts: ["prompts/a.md", "prompts/a.md"], skills: [] } })).toThrow(
      /prompts asset "prompts\/a.md" is declared twice/,
    );
    expect(() => defineWorkflow({ ...wf, assets: { prompts: [], skills: ["x", "x"] } })).toThrow(/skills asset "x"/);
  });

  it("freezes the definition", () => {
    expect(Object.isFrozen(wf)).toBe(true);
  });
});

describe("resolveWorkflowOptions", () => {
  it("is the schema defaults with no layers", () => {
    expect(resolveWorkflowOptions(wf)).toEqual({
      models: { architect: "m-default", reviewer: "r-default" },
      maxCycles: 2,
      analysis: false,
      labels: ["a"],
    });
  });

  it("applies layers in order, deep-merging objects and replacing arrays", () => {
    const resolved = resolveWorkflowOptions(wf, [
      { models: { architect: "from-default-yaml" }, labels: ["x", "y"] },
      { models: { reviewer: "from-overlay" }, maxCycles: 5 },
      { maxCycles: 1, labels: ["repo"] },
    ]);
    expect(resolved).toEqual({
      models: { architect: "from-default-yaml", reviewer: "from-overlay" },
      maxCycles: 1,
      analysis: false,
      labels: ["repo"],
    });
  });

  it("an undefined value in a layer never overrides", () => {
    expect(mergeOptionLayers([{ a: 1 }, { a: undefined }])).toEqual({ a: 1 });
  });

  it("deep-freezes the result, so a workflow cannot mutate its options", () => {
    const resolved = resolveWorkflowOptions(wf);
    expect(Object.isFrozen(resolved.models)).toBe(true);
    expect(Object.isFrozen(resolved.labels)).toBe(true);
  });

  it("names the workflow when a layer is invalid", () => {
    expect(() => resolveWorkflowOptions(wf, [{ maxCycles: -1 }])).toThrow(WorkflowOptionsError);
    expect(() => resolveWorkflowOptions(wf, [{ maxCycles: -1 }])).toThrow(/workflow "sample"/);
  });
});
