/**
 * The cron definition: when to run, and what (#435 decision 13, "crons stay
 * light data").
 *
 * A cron is configuration, not control flow, so it stays YAML after workflows
 * became TypeScript: `crons/<name>.yaml` in core, `instance/crons/<name>.yaml`
 * in an overlay (which may add a cron or shadow a built-in by `name`). The
 * `crons:` enable/disable layering, schedule overrides and per-repo opt-in are
 * unchanged. Crons used to live beside the workflows as `workflows/cron-*.yaml`
 * with `kind: cron`; the loader now refuses one found there, naming the move.
 */

import { z } from "zod";

export const CronSchema = z
  .object({
    /** Accepted for files moved from `workflows/` unchanged; carries nothing. */
    kind: z.literal("cron").optional(),
    name: z.string().min(1),
    schedule: z.string().min(1),
    /** The workflow to dispatch on each tick. Mutually exclusive with `handler`. */
    workflow: z.string().optional(),
    /** A host-side handler (`src/cron/handlers.ts`) to run on each tick. Mutually exclusive with `workflow`. */
    handler: z.string().optional(),
    /**
     * Static context merged into the workflow's input on each tick. A
     * `discover:` key names a host-side discoverer that fans the tick out per
     * PR or issue found (`src/server.ts`).
     */
    context: z.record(z.string(), z.unknown()).default({}),
    /** `unless: <predicate>` — skip registering the cron when it holds (`src/cron/jobs.ts`). */
    condition: z.object({ unless: z.string().optional() }).optional(),
  })
  .strict()
  // Exactly one, never both and never neither: the two are different execution
  // paths, so a definition carrying both would silently pick one and a
  // definition carrying neither would register a cron that ticks into the void.
  .refine((def) => !!def.workflow !== !!def.handler, {
    message: "a cron must declare exactly one of `workflow:` or `handler:`",
    path: ["workflow"],
  });

export type CronDefinition = z.infer<typeof CronSchema>;
