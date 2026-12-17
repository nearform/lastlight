import { describe, expect, it } from "vitest";

import type { InstanceResult } from "../types";
import { workflowStampRows } from "./workflowStamps";

const result = (model: string, workflowStamp?: InstanceResult["workflowStamp"]): InstanceResult =>
  ({ instance_id: `${model}-case`, model, workflowSucceeded: true, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, phases: [], workflowStamp }) as InstanceResult;

const fork = (hash: string) => ({
  name: "pr-review",
  version: "1-fork.2",
  origin: "overlay" as const,
  hash,
  forkedFrom: { workflow: "pr-review", version: "1" },
});

describe("workflowStampRows", () => {
  it("names the arms when two arms ran different edits of one fork", () => {
    const rows = workflowStampRows([result("a", fork("aaaaaaaa1111")), result("b", fork("bbbbbbbb2222"))], (m) => m.toUpperCase());
    expect(rows.map((r) => [r.text, r.arms])).toEqual([
      ["pr-review@1-fork.2 #aaaaaaaa", ["A"]],
      ["pr-review@1-fork.2 #bbbbbbbb", ["B"]],
    ]);
    expect(rows[0]!.title).toContain("forked from pr-review@1");
  });

  it("collapses a stamp every arm shares, overlay first, and ignores unstamped results", () => {
    const builtIn = { name: "issue-triage", version: "1", origin: "built-in" as const, hash: "cccccccc" };
    const rows = workflowStampRows([result("a", builtIn), result("b", builtIn), result("a", fork("dddddddd")), result("b", fork("dddddddd")), result("c")]);
    expect(rows.map((r) => [r.text, r.origin, r.arms])).toEqual([
      ["pr-review@1-fork.2 #dddddddd", "overlay", []],
      ["issue-triage@1 #cccccccc", "built-in", []],
    ]);
  });
});
