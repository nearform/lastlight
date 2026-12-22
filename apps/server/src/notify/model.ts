/**
 * Pure helpers for building and mutating a {@link ProgressModel}'s step list.
 * All functions are immutable — they return new arrays/objects and never
 * mutate their inputs, so the notifier can re-render from a fresh snapshot.
 *
 * Ported from the Mastra rebuild's `initProgress` / `setStatus` /
 * `upsertBefore` (`~/work/mac/.../workflows/build.ts`).
 */
import type { ProgressModel, ProgressStep, StepStatus } from "./types.js";

export interface ProgressModelInput {
  workflowName: string;
  /** Issue/PR number, when the run is issue-scoped. */
  number?: number;
  /** What the title names when there's no number: a Jira ticket's key. */
  ref?: string;
  issueTitle?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  /**
   * Deep link to the live run on the admin dashboard. Rendered as a meta line
   * so the GitHub comment (and Slack message) carries a "watch it run" link.
   * Built with {@link runDashboardUrl}; omitted when no public URL is configured.
   */
  runUrl?: string;
}

/**
 * Admin-dashboard deep link for a single workflow run. Shared by the notifier
 * (the in-place checklist's meta line) and the Slack dispatch ack so the two
 * never drift. Returns `undefined` when `publicUrl` is unset.
 */
export function runDashboardUrl(
  publicUrl: string | undefined,
  runId: string,
  workflowName: string,
): string | undefined {
  if (!publicUrl) return undefined;
  const base = publicUrl.replace(/\/+$/, "");
  return `${base}/admin/?run=${encodeURIComponent(runId)}&tab=runs&wf=${encodeURIComponent(workflowName)}`;
}

/**
 * The heading, subtitle and meta lines around a run's step list (a durable
 * workflow's comes from its definition's `checklist`,
 * `workflows/durable/checklist.ts`).
 */
export function progressModelFor(
  steps: ProgressStep[],
  input: ProgressModelInput,
): ProgressModel {
  // A run with no issue/PR number is scoped by its Jira ticket (#501), else
  // by its repo (a Slack-started explore); with none, the title is the bare
  // workflow name (never `explore for explore`).
  const titleScope =
    input.number !== undefined
      ? `#${input.number}`
      : input.ref ?? (input.owner && input.repo ? `${input.owner}/${input.repo}` : undefined);
  const meta: string[] = [];
  if (input.owner && input.repo && input.branch) {
    // A PR's head branch is its author's choice, so the URL carries it
    // percent-encoded per path segment: no `)`, `|`, `<` or `>` in it can end
    // the link. The label is code; each surface escapes it as its own text.
    const path = input.branch.split("/").map(encodeURIComponent).join("/");
    meta.push(
      `Branch: [\`${input.branch}\`](https://github.com/${input.owner}/${input.repo}/tree/${path})`,
    );
  }
  if (input.runUrl) {
    meta.push(`Live run: [watch on the dashboard](${input.runUrl})`);
  }
  return {
    title: titleScope ? `${input.workflowName} for ${titleScope}` : input.workflowName,
    subtitle: input.issueTitle || undefined,
    meta: meta.length > 0 ? meta : undefined,
    steps,
  };
}

/** Return a copy of `steps` with `key`'s status (and optional detail) updated. */
export function setStep(
  steps: ProgressStep[],
  key: string,
  status: StepStatus,
  detail?: string,
): ProgressStep[] {
  let found = false;
  const next = steps.map((s) => {
    if (s.key !== key) return s;
    found = true;
    // Preserve an existing detail when the caller doesn't supply a new one.
    return { ...s, status, detail: detail ?? s.detail };
  });
  // Unknown key → append so a stray transition still shows up rather than
  // silently vanishing.
  if (!found) next.push({ key, label: key, status, detail });
  return next;
}

/**
 * Insert `entry` before the step keyed `beforeKey`. If the key already exists
 * it's updated in place; if `beforeKey` is omitted or not found, `entry` is
 * appended. Used for loop iterations (re-review / fix cycles) that should sit
 * just above the terminal step.
 */
export function upsertBefore(
  steps: ProgressStep[],
  entry: ProgressStep,
  beforeKey?: string,
): ProgressStep[] {
  if (steps.some((s) => s.key === entry.key)) {
    return steps.map((s) => (s.key === entry.key ? { ...s, ...entry } : s));
  }
  const idx = beforeKey ? steps.findIndex((s) => s.key === beforeKey) : -1;
  if (idx < 0) return [...steps, entry];
  return [...steps.slice(0, idx), entry, ...steps.slice(idx)];
}
