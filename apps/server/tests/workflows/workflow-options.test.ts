/**
 * The operator's `workflows.<name>:` blocks (#435 Phase 6, decision 11),
 * checked at boot against each registered workflow's `options` schema.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { unknownOptionKeys, validateWorkflowOptionBlocks } from "#src/workflows/workflow-options.js";
import { builtInDurableWorkflows, portConfigLayer } from "#src/workflows/durable/workflows/index.js";
import type { DurableConfigView } from "#src/workflows/durable/workflows/config-view.js";

const notes = defineWorkflow({
  name: "release-notes",
  version: "1",
  options: z.object({
    maxEntries: z.number().int().positive().default(10),
    format: z.object({ heading: z.string().default("Changes"), bullets: z.boolean().default(true) }).default({ heading: "Changes", bullets: true }),
    labels: z.record(z.string(), z.string()).default({}),
    extra: z.object({}).catchall(z.unknown()).default({}),
  }),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run() {
    return { success: true, summary: "" };
  },
});
const defs = [...builtInDurableWorkflows, notes];

describe("validateWorkflowOptionBlocks", () => {
  it("accepts declared keys, nested ones, record keys and an open object's keys", () => {
    expect(() =>
      validateWorkflowOptionBlocks(
        { "release-notes": { maxEntries: 20, format: { heading: "What's new" }, labels: { bug: "Fixes" }, extra: { any: 1 } } },
        defs,
      ),
    ).not.toThrow();
  });

  it("accepts a block for a built-in", () => {
    const triage = builtInDurableWorkflows.find((d) => d.name === "issue-triage")!;
    const key = Object.keys((triage.options as unknown as { shape: Record<string, unknown> }).shape)[0]!;
    const value = (triage.options.parse({}) as Record<string, unknown>)[key];
    expect(() => validateWorkflowOptionBlocks({ "issue-triage": { [key]: value } }, defs)).not.toThrow();
  });

  it("fails on a typo, naming the workflow and the key", () => {
    expect(() => validateWorkflowOptionBlocks({ "release-notes": { maxEntires: 20 } }, defs)).toThrow(
      'config.yaml `workflows.release-notes`: "maxEntires" is not an option of workflow "release-notes"',
    );
  });

  it("fails on a nested typo with its dotted path", () => {
    expect(() => validateWorkflowOptionBlocks({ "release-notes": { format: { heding: "x" } } }, defs)).toThrow(
      '"format.heding" is not an option',
    );
  });

  it("fails on a value the schema rejects", () => {
    expect(() => validateWorkflowOptionBlocks({ "release-notes": { maxEntries: -1 } }, defs)).toThrow(
      /`workflows.release-notes`: invalid options: release-notes.maxEntries: /,
    );
  });

  it("fails on a workflow that is not registered", () => {
    expect(() => validateWorkflowOptionBlocks({ "release-note": {} }, defs)).toThrow(
      'config.yaml `workflows.release-note`: no workflow named "release-note" is registered',
    );
  });
});

describe("validateWorkflowOptionBlocks — over the workflow's configLayer", () => {
  /** An overlay workflow whose `strict` mode needs an option its own configLayer supplies. */
  const audit = defineWorkflow({
    name: "license-audit",
    version: "1",
    options: z
      .object({ allowed: z.array(z.string()).default([]), strict: z.boolean().default(false) })
      .refine((o) => !o.strict || o.allowed.length > 0, { message: "strict needs an allowed list" }),
    policy: { gitAccess: "read", workspace: "per-run" },
    async run() {
      return { success: true, summary: "" };
    },
  });
  const auditLayer = () => ({ allowed: ["MIT"] });
  const view = { models: {}, variants: {}, approval: {} } as unknown as DurableConfigView;
  const base = {
    view,
    configLayer: (name: string, cfg: DurableConfigView) =>
      name === "license-audit" ? auditLayer() : portConfigLayer(name, cfg, []),
  };
  const all = [...builtInDurableWorkflows, audit];

  it("accepts a block that relies on a required option its configLayer supplies", () => {
    expect(() => validateWorkflowOptionBlocks({ "license-audit": { strict: true } }, all, base)).not.toThrow();
  });

  it("still refuses a value the schema rejects once merged", () => {
    expect(() => validateWorkflowOptionBlocks({ "license-audit": { strict: "yes" } }, all, base)).toThrow(/invalid options/);
    // Without the configLayer under it, the same block is refused.
    expect(() => validateWorkflowOptionBlocks({ "license-audit": { strict: true } }, all)).toThrow(/strict needs an allowed list/);
  });

  it("refuses an option composed from the approval / autonomy config, pointing at approval:", () => {
    expect(() =>
      validateWorkflowOptionBlocks({ build: { approvalGates: { post_architect: false } } }, all, base),
    ).toThrow(/`workflows.build`: "approvalGates" is set per run from the `approval:` \/ `autonomy:` config/);
    expect(() => validateWorkflowOptionBlocks({ build: { autonomous: true } }, all, base)).toThrow(/"autonomous"/);
    expect(() =>
      validateWorkflowOptionBlocks({ build: { autonomyMerge: { effective: "auto" } } }, all, base),
    ).toThrow(/"autonomyMerge"/);
  });

  it("lets a build block set an operator option the approval config does not compose", () => {
    expect(() => validateWorkflowOptionBlocks({ build: { maxCycles: 3 } }, all, base)).not.toThrow();
  });
});

describe("unknownOptionKeys", () => {
  it("walks through default/optional wrappers", () => {
    const schema = z.object({ a: z.object({ b: z.number().optional() }).optional() });
    expect(unknownOptionKeys(schema, { a: { b: 1, c: 2 }, d: 3 })).toEqual(["a.c", "d"]);
  });
});
