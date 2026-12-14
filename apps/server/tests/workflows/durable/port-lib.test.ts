/**
 * The port helpers in `workflows/durable/lib/` (#435 Phase 2) on the
 * in-memory engine: `phaseNote` / `postFinal` (the YAML `messages:` block and
 * `final_message` as checklist meta) and `sandboxAvailable` (the YAML
 * `requires_sandbox` / `sandbox_image: qa` gate as one recorded step), plus
 * `modelFor` / `variantFor` (the YAML engine's model fallback; every port's
 * chain is checked against the YAML engine itself by `support/yaml-parity.ts`).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, type HostInfo, type WorkflowContext } from "lastlight-workflow-engine/durable";
import { workflowTest } from "lastlight-workflow-engine/durable/testing";
import { phaseNote, postFinal } from "#src/workflows/durable/lib/phase-notes.js";
import { sandboxAvailable, type SandboxRequirement } from "#src/workflows/durable/lib/sandbox.js";
import { modelFor, variantFor } from "#src/workflows/durable/workflows/config-view.js";

const wf = (body: (ctx: WorkflowContext<unknown>) => Promise<string | void>) =>
  defineWorkflow({
    name: "port-lib-test",
    version: "1",
    options: z.object({}),
    policy: { gitAccess: "read", workspace: "per-run" },
    run: async (ctx) => ({ success: true, summary: (await body(ctx as WorkflowContext<unknown>)) ?? "ok" }),
  });

describe("phaseNote / postFinal", () => {
  it("map each event to its step status and message, render vars, and pass the final result as a var", async () => {
    const M = { onStart: "Working on #{{issueNumber}}", onSuccess: "Done: {{what}}", onFailure: "Failed" };
    const t = workflowTest(
      wf(async (ctx) => {
        await phaseNote(ctx, "demo", "start", M);
        await phaseNote(ctx, "demo", "success", M, { what: "video" });
        await phaseNote(ctx, "qa", "failure", M);
        await phaseNote(ctx, "qa2", "skipped", M); // no onSkippedDone: a bare transition
        await postFinal(ctx, "final", "see {{issueNumber}}");
      }),
      { vars: { issueNumber: 7 } },
    );
    expect((await t.run()).status).toBe("completed");
    expect(t.notifyCalls).toEqual([
      { message: "Working on #7", meta: { step: "demo", status: "running" } },
      { message: "Done: video", meta: { step: "demo", status: "done" } },
      { message: "Failed", meta: { step: "qa", status: "failed" } },
      { message: "", meta: { step: "qa2", status: "skipped" } },
      { message: "see {{issueNumber}}", meta: { footer: true } },
    ]);
    expect(t.executed()).toEqual(["notify:demo:start", "notify:demo:success", "notify:qa:failure", "notify:qa2:skipped", "notify:final"]);
  });
});

describe("sandboxAvailable", () => {
  const answer = async (host: HostInfo | undefined, req: SandboxRequirement) => {
    let got: boolean | undefined;
    const t = workflowTest(
      wf(async (ctx) => {
        got = await sandboxAvailable(ctx, "demo", req);
      }),
      host ? { services: { host } } : {},
    );
    await t.run();
    return got;
  };
  const docker = (qa: boolean): HostInfo => ({ sandbox: "docker", qaImageAvailable: () => qa });

  it("answers the YAML scheduler's gate: backend first, then the QA image on docker only", async () => {
    expect(await answer(docker(true), { requires: "docker", image: "qa" })).toBe(true);
    expect(await answer(docker(false), { requires: "docker", image: "qa" })).toBe(false);
    expect(await answer(docker(false), { requires: "docker" })).toBe(true);
    expect(await answer({ sandbox: "gondolin", qaImageAvailable: () => false }, { requires: "docker", image: "qa" })).toBe(false);
    // The harness default host: no docker.
    expect(await answer(undefined, { requires: "docker" })).toBe(false);
    expect(await answer(undefined, { requires: "none" })).toBe(true);
  });

  it("is one recorded step: a replay keeps the first answer and never re-reads the host", async () => {
    let checks = 0;
    let qa = true;
    const seen: boolean[] = [];
    const t = workflowTest(
      wf(async (ctx) => {
        seen.push(await sandboxAvailable(ctx, "demo", { requires: "docker", image: "qa" }));
        await ctx.sleep("wait", "10m");
      }),
      {
        services: {
          host: {
            sandbox: "docker",
            qaImageAvailable: () => {
              checks++;
              return qa;
            },
          },
        },
      },
    );
    expect((await t.run()).status).toBe("parked");
    qa = false; // the host lost the image while the run was parked
    await t.restart();
    expect((await t.elapse("10m")).status).toBe("completed");
    expect(seen.every((v) => v)).toBe(true);
    expect(checks).toBe(1);
    expect(t.executed().filter((n) => n === "demo:available")).toHaveLength(1);
  });
});

describe("modelFor / variantFor", () => {
  it("template key, then the phase, then the default, then the loop fix's fallback task", () => {
    const cfg = (models: Record<string, string>, variants: Record<string, string> = {}) => ({ models: { default: "", ...models }, variants });
    expect(modelFor(cfg({ tpl: "m/t", ph: "m/p", default: "m/d" }), "tpl", "ph")).toBe("m/t");
    expect(modelFor(cfg({ ph: "m/p", default: "m/d" }), "tpl", "ph")).toBe("m/p");
    expect(modelFor(cfg({ default: "m/d", fb: "m/f" }), "tpl", "ph", "fb")).toBe("m/d");
    expect(modelFor(cfg({ fb: "m/f" }), "tpl", "ph", "fb")).toBe("m/f");
    expect(modelFor(cfg({}), "tpl", "ph")).toBe("");
    // No `variant:` declared: no template key.
    expect(variantFor(cfg({}, { tpl: "high", ph: "low" }), undefined, "ph")).toBe("low");
    expect(variantFor(cfg({}, {}), undefined, "ph")).toBe("");
  });
});
