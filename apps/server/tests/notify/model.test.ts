import { describe, it, expect } from "vitest";
import { setStep, upsertBefore, progressModelFor, runDashboardUrl } from "#src/notify/model.js";
import type { ProgressStep } from "#src/notify/types.js";

const steps = (): ProgressStep[] => [
  { key: "a", label: "A", status: "pending" },
  { key: "b", label: "B", status: "pending" },
  { key: "c", label: "C", status: "pending" },
];

describe("setStep", () => {
  it("updates status + detail for the matching key without mutating input", () => {
    const input = steps();
    const out = setStep(input, "b", "running", "working");
    expect(out[1]).toEqual({ key: "b", label: "B", status: "running", detail: "working" });
    // immutability
    expect(input[1].status).toBe("pending");
    expect(out).not.toBe(input);
  });

  it("preserves existing detail when none supplied", () => {
    const out1 = setStep(steps(), "a", "running", "step one");
    const out2 = setStep(out1, "a", "done");
    expect(out2[0].detail).toBe("step one");
    expect(out2[0].status).toBe("done");
  });

  it("appends an unknown key instead of dropping the transition", () => {
    const out = setStep(steps(), "z", "failed", "boom");
    expect(out).toHaveLength(4);
    expect(out[3]).toEqual({ key: "z", label: "z", status: "failed", detail: "boom" });
  });
});

describe("upsertBefore", () => {
  it("inserts a new step before the named key", () => {
    const out = upsertBefore(steps(), { key: "x", label: "X", status: "running" }, "c");
    expect(out.map((s) => s.key)).toEqual(["a", "b", "x", "c"]);
  });

  it("updates in place when the key already exists", () => {
    const seeded = upsertBefore(steps(), { key: "x", label: "X", status: "running" }, "c");
    const out = upsertBefore(seeded, { key: "x", label: "X", status: "done", detail: "ok" }, "c");
    expect(out.filter((s) => s.key === "x")).toHaveLength(1);
    expect(out.find((s) => s.key === "x")?.status).toBe("done");
  });

  it("appends when beforeKey is omitted or not found", () => {
    expect(upsertBefore(steps(), { key: "x", label: "X", status: "running" }).map((s) => s.key)).toEqual([
      "a", "b", "c", "x",
    ]);
    expect(
      upsertBefore(steps(), { key: "y", label: "Y", status: "running" }, "nope").map((s) => s.key),
    ).toEqual(["a", "b", "c", "y"]);
  });
});

describe("runDashboardUrl", () => {
  it("builds an encoded run deep link and trims a trailing slash", () => {
    expect(runDashboardUrl("https://ll.example.com/", "run 1", "build")).toBe(
      "https://ll.example.com/admin/?run=run%201&tab=runs&wf=build",
    );
  });

  it("returns undefined when no public URL is configured", () => {
    expect(runDashboardUrl(undefined, "r1", "build")).toBeUndefined();
  });
});

describe("progressModelFor", () => {
  const steps = [{ key: "guardrails", label: "Guardrails", status: "pending" as const }];

  it("adds a live-run meta line when runUrl is set, after the branch link", () => {
    const model = progressModelFor(steps, {
      workflowName: "build",
      number: 936,
      owner: "o",
      repo: "r",
      branch: "lastlight/936",
      runUrl: "https://ll.example.com/admin/?run=abc&tab=runs&wf=build",
    });
    expect(model.meta).toEqual([
      "Branch: [`lastlight/936`](https://github.com/o/r/tree/lastlight/936)",
      "Live run: [watch on the dashboard](https://ll.example.com/admin/?run=abc&tab=runs&wf=build)",
    ]);
  });

  it("omits the live-run line when runUrl is absent", () => {
    const model = progressModelFor(steps, {
      workflowName: "build",
      number: 936,
      owner: "o",
      repo: "r",
      branch: "lastlight/936",
    });
    expect(model.meta?.some((m) => m.startsWith("Live run:"))).toBe(false);
  });

  it("titles a run by its number, else its repo, else the bare workflow name (never `explore for explore`)", () => {
    expect(progressModelFor(steps, { workflowName: "build", number: 936, owner: "o", repo: "r" }).title).toBe("build for #936");
    expect(progressModelFor(steps, { workflowName: "explore", owner: "o", repo: "r" }).title).toBe("explore for o/r");
    expect(progressModelFor(steps, { workflowName: "explore" }).title).toBe("explore");
  });
});

describe("progressModelFor's title for a Jira run (#501)", () => {
  it("names the ticket where an issue's number would be, ahead of the repo", () => {
    expect(progressModelFor(steps(), { workflowName: "explore", ref: "KAN-7", owner: "o", repo: "r" }).title).toBe("explore for KAN-7");
  });
});
