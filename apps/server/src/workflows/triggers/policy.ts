/**
 * The router's policy helpers, shared with the trigger guards (#435 Phase 6,
 * slice 2c). Moved out of `engine/router.ts` unchanged, so the router and the
 * guards that replace its branches answer every question the same way.
 *
 * Must never import `workflows/catalog.ts` or the classifier: the catalog
 * imports the built-in ports, the ports import the guards, and the guards
 * import this (`tests/workflows/triggers/import-cycle.test.ts`).
 */

import type { EventEnvelope } from "../../connectors/types.js";
import { getManagedRepos, isManagedRepo } from "../../managed-repos.js";
import {
  getAutonomyConfig,
  getReviewConfig,
  type AutonomyStageConfig,
  type ReviewConfig,
} from "../../config/config.js";
import { logger } from "../../logging/logger.js";

// The router's component, deliberately: these lines are the router's own,
// moved, and an operator's log filters name it.
const log = logger("router");

/**
 * Resolve the target repo's `.lastlight/` POLICY layer for a workflow — the
 * seam the dispatcher carries (`DispatchDeps.resolveRepoPolicy`). See
 * `RouterDeps.resolveRepoPolicy` for why routing reads it at all.
 */
export type ResolveRepoPolicy = (
  workflowName: string,
  context: Record<string, unknown>,
) => Promise<{ review?: Partial<ReviewConfig> } | undefined>;

/**
 * Every label that requests a review for this PR — the operator's
 * `review.requestLabel` plus the target repo's, when it sets one.
 *
 * A SET rather than one value, because both are legitimate: an operator's label
 * is the deployment-wide affordance and a repo's is that repo's own, and
 * honouring only one of them makes the other silently inert. Like the repo
 * layer's one-way policy clamps, this is add-only — a repo can name an
 * ADDITIONAL label, never take the operator's away.
 *
 * Never throws and never blocks the route: the repo layer is best-effort
 * everywhere it is read (`resolveRepoRunConfig` degrades to the operator config
 * on a failed fetch), and a router that 500s because GitHub had a bad minute
 * would drop the event entirely.
 */
export async function reviewRequestLabels(
  handler: string,
  envelope: EventEnvelope,
  deps: { resolveRepoPolicy?: ResolveRepoPolicy },
): Promise<ReadonlySet<string>> {
  const labels = new Set<string>();
  const operator = getReviewConfig().requestLabel;
  if (operator) labels.add(operator);
  if (!deps.resolveRepoPolicy || !envelope.repo) return labels;
  try {
    const layer = await deps.resolveRepoPolicy(handler, {
      repo: envelope.repo,
      prNumber: envelope.prNumber,
    });
    const repoLabel = layer?.review?.requestLabel;
    if (typeof repoLabel === "string" && repoLabel) labels.add(repoLabel);
  } catch (err: unknown) {
    log.warn("Could not resolve review.requestLabel; using the operator's only", {
      repo: envelope.repo,
      err,
    });
  }
  return labels;
}

/**
 * The autonomy stage a just-added label ENTERS, or undefined for every other
 * label — which is nearly every label, and is the point.
 *
 * Modelled on `reviewRequestLabels` above and held to the same discipline: it
 * never throws and never blocks the route. A router that 500s because one
 * config read had a bad minute drops the event entirely, so a failure here
 * answers "no stage" — the direction that ignores, never the one that spends.
 *
 * The one real difference, and it is deliberate: this does NOT consult the repo
 * layer. `autonomy` is OPERATOR-ONLY by design — entering a stage is a SPEND
 * decision on the operator's budget, against the operator's agent — so there is
 * no repo-settable stage label to merge in. (`review.requestLabel` is the
 * opposite case, and legitimately so: a repo naming an ADDITIONAL label is only
 * ever asking for a review of its own pull request.) That makes this a pure map
 * lookup over `getAutonomyConfig().stages` with no config fetch at all —
 * strictly cheaper than the `pr.labeled` branch it otherwise mirrors, which
 * pays one cached repo-layer resolution per event.
 */
export function stageForLabel(
  addedLabel: string | undefined,
): { name: string; stage: AutonomyStageConfig } | undefined {
  if (!addedLabel) return undefined;
  try {
    for (const [name, stage] of Object.entries(getAutonomyConfig().stages)) {
      if (stage.enter === addedLabel) return { name, stage };
    }
  } catch (err: unknown) {
    log.warn("Could not resolve the autonomy stages; treating the label as no stage", {
      addedLabel,
      err,
    });
  }
  return undefined;
}

/** Friendly reply when a Slack/CLI command targets an unmanaged repo. */
export function unmanagedRepoReply(repo: string): string {
  return (
    `❌ I'm not configured to work on \`${repo}\`.\n` +
    `Managed repos: ${getManagedRepos().map((r) => `\`${r}\``).join(", ")}.\n` +
    `Ask cliftonc to add it.`
  );
}

/**
 * Managed-repo gate shared by every Slack command that targets a repo.
 * Returns `{ ok: true, repo }` when the repo is present and managed, or
 * `{ ok: false, reply }` carrying the text to answer with — a missing-repo
 * prompt or the unmanaged-repo reply.
 */
export function managedRepoGate(
  repo: string | undefined,
  missingReply: string,
): { ok: true; repo: string } | { ok: false; reply: string } {
  if (!repo) return { ok: false, reply: missingReply };
  if (!isManagedRepo(repo)) return { ok: false, reply: unmanagedRepoReply(repo) };
  return { ok: true, repo };
}

/** Author associations that can trigger builds via @mention */
export const MAINTAINER_ROLES: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Escape a string for safe interpolation into a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Bot-mention matchers derived from the configured bot handle (`getBotName()`,
 * e.g. `last-light` / `nearform-lastlight`). Only the configured handle
 * matches — there is no legacy `@last-light` fallback (the default handle is
 * already `last-light`, so existing deployments are unaffected).
 * `command` builds `@<handle> <cmd>...` matchers for the structured commands.
 */
export function botMatchers(handle: string) {
  const h = escapeRegExp(handle);
  return {
    /** Bare mention gate — case-insensitive. */
    mention: new RegExp(`@${h}\\b`, "i"),
    /** The mention at the start of a message, with what separates it from the rest: addressing, not content. */
    leadingMention: new RegExp(`^\\s*@${h}\\b[\\s,:]*`, "i"),
    command: (pattern: string) => new RegExp(`@${h}\\s+${pattern}`, "i"),
  };
}
