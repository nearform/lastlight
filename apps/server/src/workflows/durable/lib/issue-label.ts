/**
 * A label the harness puts on the run's issue, so the agent turn that decided
 * it can run with a `read` token (the `answer` port labels its issue
 * `question` this way). The label is the port's constant, never agent output.
 */
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { GitHubClient } from "../../../engine/github/github.js";

/** Add `args.label` to the run's GitHub issue (its frozen `owner`/`repo`/`issueNumber`). */
export const ISSUE_LABEL_EFFECT = "github:add-issue-label";

/** What {@link ISSUE_LABEL_EFFECT} answers. Best effort: a failure is an answer, not a throw. */
export type IssueLabelResult = { ok: true } | { ok: false; error: string };

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,49}$/;

export function issueLabelEffects(deps: { github: Pick<GitHubClient, "addLabels"> | null | undefined; log: LoggerPort }): Record<string, AppEffect> {
  return {
    [ISSUE_LABEL_EFFECT]: async ({ runId, input, args }) => {
      const label = (args as { label?: unknown } | null)?.label;
      const { owner, repo, issueNumber } = input.vars;
      const result = await addLabel(deps, { owner, repo, issueNumber, label });
      if (!result.ok) deps.log.warn("Could not label the run's issue", { runId, label: typeof label === "string" ? label : undefined, error: result.error });
      return result as unknown as Json;
    },
  };
}

async function addLabel(
  deps: { github: Pick<GitHubClient, "addLabels"> | null | undefined },
  t: { owner: unknown; repo: unknown; issueNumber: unknown; label: unknown },
): Promise<IssueLabelResult> {
  if (typeof t.label !== "string" || !LABEL_RE.test(t.label)) return { ok: false, error: "invalid label" };
  if (typeof t.owner !== "string" || typeof t.repo !== "string" || !t.owner || !t.repo) return { ok: false, error: "no repository" };
  if (typeof t.issueNumber !== "number" || !Number.isSafeInteger(t.issueNumber) || t.issueNumber <= 0) return { ok: false, error: "no issue" };
  if (!deps.github) return { ok: false, error: "no GitHub client" };
  try {
    await deps.github.addLabels(t.owner, t.repo, t.issueNumber, [t.label]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
