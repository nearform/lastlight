import { describe, expect, it } from "vitest";
import { graphStepName } from "#src/workflows/durable/graph-names.js";

describe("graphStepName", () => {
  it.each([
    ["triage", "triage"],
    ["reviewer:fix:2", "reviewer:fix:2"],
    ["approval:post_architect:request", "approval:post_architect"],
    ["approval:post_architect:check", "approval:post_architect"],
    ["approval:post_architect", "approval:post_architect"],
    ["admit:capacity:park", "admit:capacity"],
    ["admit:capacity:check", "admit:capacity"],
    ["admit:capacity", "admit:capacity"],
    ["admit:triage:usage-limit:1:park", "triage"],
    ["admit:triage:usage-limit:2:check", "triage"],
    ["admit:triage:usage-limit:2", "triage"],
    ["admit:triage:quota:3:park", "triage"],
    ["admit:triage:quota:3", "triage"],
    ["triage:resume:1", "triage"],
    ["notify:done", "notify:done"],
  ])("%s → %s", (recorded, node) => {
    expect(graphStepName(recorded)).toBe(node);
  });
});
