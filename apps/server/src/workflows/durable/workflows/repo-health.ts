/**
 * `repo-health` on the durable engine (#435 Phase 2).
 *
 * The YAML (`workflows/repo-health.yaml`) is one agent phase, `report`, on the
 * `repo-health` skill with a `read` token, and no marker, messages or
 * output: the turn's success is the run's. Here it is one `ctx.agent` step.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "./config-view.js";

export const options = z.object({
  /** The `report` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `report` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type RepoHealthOptions = z.output<typeof options>;

/**
 * `model: "{{models.health}}"`, falling back as the YAML engine does to the
 * phase's own key (`models.report || models.default`); no `variant:`, so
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
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
  chat: {
    summary: "A weekly repo health report",
    deflect: ["weekly health report", "repo health", "health check on <repo>"],
    reply: "\"Weekly health reports run on a cron schedule, not on demand from chat — ask a maintainer to configure the repo-health cron, or run `npm run cli -- health owner/repo` from the harness host.\" (health is NOT an interactive chat trigger; do not suggest typing it here.)",
  },
  run: (ctx) => run(ctx),
});
