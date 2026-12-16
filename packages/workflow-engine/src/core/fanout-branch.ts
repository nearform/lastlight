/**
 * The fan-out branch vocabulary — a branch, a dynamic `branch:` template, the
 * `branches_from:` manifest pointer, and the branch-name rule. Shared by the
 * YAML phase schema and `dynamic-branches.ts` (which the durable pr-review
 * workflow uses), so it lives apart from the schema module.
 */
import { z } from "zod";
import { TemplatedNumberSchema } from "./templated-number.js";
import { CommandPolicySchema } from "./command-policy.js";

/**
 * One branch of a `type: fanout` phase — a single agent session run
 * CONCURRENTLY with its siblings inside the phase's one provisioned workspace.
 *
 * `name` is deliberately restricted to `[A-Za-z0-9-]` (no underscores). Every
 * branch gets its own `executions` row keyed `<phase>_branch_<name>`, plus
 * `_retry` / `_check` variants, and {@link PhaseRef.parse} has to split those
 * back apart against a BASE phase name that may itself contain underscores
 * (`survey_contract`). Forbidding `_` in the branch half is what makes the split
 * unambiguous rather than heuristic.
 */
/** Why `name` is not a valid fan-out branch name, or `undefined` if it is.
 * Shared by the schema (static branches) and {@link resolveDynamicBranches}
 * (names rendered from a runtime manifest), so both refuse the same names. */
export function branchNameError(name: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name)) {
    return "a fanout branch name must be alphanumeric with hyphens (no underscores — see PhaseRef)";
  }
  if (/-(retry|check|regate)$/.test(name)) {
    return "a fanout branch name may not end in `-retry`, `-check` or `-regate` (reserved ledger suffixes)";
  }
  return undefined;
}

const FanoutBranchFields = {
    /** Prompt template for this branch. Falls back to the phase's own `prompt`. */
    prompt: z.string().optional(),
    /** Skill override for this branch. Falls back to the phase's `skill`/`skills`. */
    skill: z.string().optional(),
    skills: z.array(z.string()).min(1).optional(),
    /** Model / reasoning-effort override. Falls back to the phase's. */
    model: z.string().optional(),
    variant: z.string().optional(),
    /**
     * Command-policy override for this branch. REPLACES the phase's
     * `command_policy` whole (no per-class merge), like `model` and `skills`.
     */
    command_policy: CommandPolicySchema.optional(),
    /**
     * Post-branch condition, run in the SAME workspace after every branch has
     * joined. Observational, exactly like a `generic_loop.until_bash` on a loop
     * with `max_iterations: 1`: it records a `<phase>_branch_<name>_check`
     * ledger row with `condition_met` / `condition_not_met` and can never fail
     * the phase. Literal shell only — `{{` is rejected, same as everywhere else.
     */
    until_bash: z.string().optional(),
    /** Per-branch timeout for `until_bash` (seconds). */
    timeout_seconds: TemplatedNumberSchema.optional(),
    /**
     * A workspace file whose CONTENTS are appended to this branch's rendered
     * prompt — resolved **relative to the agent's own working directory** and
     * read by the harness, never by the model.
     *
     * **This exists because a path in a prompt is not a path.** Measured across
     * three stored pr-review runs (2026-08-22): of 120 non-spec survey branches,
     * 27 first-turn reads of the per-family obligations file went to
     * `<workspaceRoot>/.lastlight/…` instead of `<checkout>/.lastlight/…` and
     * hit ENOENT; 23 of those branches never recovered. Every single failure
     * was the workspace-root ABSOLUTE form and every one of the 98 relative
     * reads succeeded — the model was joining the prompt's relative path onto
     * the only absolute base it had been handed at that point, the skill bundle
     * (`<workspaceRoot>/.lastlight-skills/<phase>/<skill>/SKILL.md`), which sits
     * one level ABOVE the checkout. Those branches then took the prompt's
     * "if the file does not exist, work the diff directly" escape hatch, so a
     * SEEDED pass silently became an unseeded one and which questions got asked
     * varied per run.
     *
     * Appending the bytes removes the resolution from the model entirely: the
     * harness reads the file at the same base the deterministic phases wrote it
     * (`ProvisionResult.hostAgentCwd`, the host view of the very `cwd` a
     * `type: bash` phase runs in), so the producer and the consumer cannot
     * disagree about where the file is. A file the harness cannot read appends a
     * LOUD notice naming the path instead — "nobody looked" never renders as
     * "looked and found none".
     */
    context_file: z.string().optional(),
};

export const FanoutBranchSchema = z
  .object({
    /** Branch identity — the ledger key, the skill-bundle key, and the label. */
    name: z.string().superRefine((n, ctx) => {
      const err = branchNameError(n);
      if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
    }),
    ...FanoutBranchFields,
  })
  .refine((b) => !(b.skill && b.skills), {
    message: "a fanout branch cannot specify both `skill` and `skills`",
  });

export type FanoutBranch = z.infer<typeof FanoutBranchSchema>;

/**
 * The `branch:` template of a dynamic fan-out — a {@link FanoutBranch} whose
 * string fields are rendered once per manifest item with `{{item.*}}` in scope
 * (see `dynamic-branches.ts`). `name` is only checked AFTER rendering, so here
 * it is any non-empty template. `until_bash` may carry `{{item.*}}` for the
 * same reason: it is literal shell by the time it runs.
 */
export const FanoutBranchTemplateSchema = z
  .object({
    name: z.string().min(1),
    ...FanoutBranchFields,
  })
  .refine((b) => !(b.skill && b.skills), {
    message: "a fanout `branch:` template cannot specify both `skill` and `skills`",
  })
  .refine((b) => (b.until_bash?.match(/\{\{[^}]*\}\}/g) ?? []).every((m) => /^\{\{item\.[\w-]+\}\}$/.test(m)), {
    message: "a fanout `branch.until_bash` may only use `{{item.<key>}}` placeholders (it is shell — run context never renders into it)",
  });

export type FanoutBranchTemplate = z.infer<typeof FanoutBranchTemplateSchema>;

/**
 * Where a dynamic fan-out reads its branch list: a JSON manifest
 * `{ "items": [ { "id": …, …scalars } ] }`, relative to the agent's working
 * directory (the same base as `context_file`), written by an earlier phase.
 * `max` is the spend cap — items past it are dropped, loudly.
 */
export const BranchesFromSchema = z
  .object({
    file: z
      .string()
      .min(1)
      .refine((f) => !f.startsWith("/") && !f.split(/[\\/]/).includes(".."), {
        message: "`branches_from.file` must be a relative path inside the workspace (no leading `/`, no `..`)",
      }),
    max: z.number().int().positive(),
  })
  .strict();

export type BranchesFrom = z.infer<typeof BranchesFromSchema>;
