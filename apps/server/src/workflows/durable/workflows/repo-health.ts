/**
 * `repo-health` on the durable engine (#435 Phase 2).
 *
 * One agent step, `report`, on the `repo-health` skill with a `read` token,
 * and no marker, messages or output: the turn's success is the run's.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "lastlight-core/workflows";

export const options = z.object({
  /** The `report` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `report` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type RepoHealthOptions = z.output<typeof options>;

/**
 * `models.health`, falling back (`modelFor`) to the step's own key
 * (`models.report || models.default`); the variant is
 * `variants.report || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<RepoHealthOptions> {
  return {
    model: modelFor(cfg, "health", "report"),
    variant: variantFor(cfg, undefined, "report"),
  };
}

export async function run(ctx: WorkflowContext<RepoHealthOptions>, opts: RepoHealthOptions = ctx.options): Promise<WorkflowOutcome> {
  const report = await ctx.agent("report", {
    skills: ["repo-health"],
    context: ["owner", "repo"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "read",
  });
  if (!report.success) return { success: false, summary: report.error || `report failed (${report.stopReason ?? "unknown"})` };
  return { success: true, summary: "Health report done" };
}

export const definition = defineWorkflow({
  name: "repo-health",
  version: "1",
  description:
    "Generate a health report for a repository: open issues, stale issues, PR velocity, label distribution. Repo-scoped, with no specific issue or PR.",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  // What the classifier and router read for this workflow (`catalog.ts`).
  chat: {
    summary: "A weekly repo health report",
    deflect: ["weekly health report", "repo health", "health check on <repo>"],
    reply: "\"Weekly health reports run on a cron schedule, not on demand from chat — ask a maintainer to configure the repo-health cron, or run `npm run cli -- health owner/repo` from the harness host.\" (health is NOT an interactive chat trigger; do not suggest typing it here.)",
  },
  assets: { prompts: [], skills: ["repo-health"] },
  run: (ctx) => run(ctx),
});
