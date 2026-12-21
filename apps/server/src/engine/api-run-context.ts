/**
 * What an external caller of `POST /api/run` may put in a run's context.
 *
 * The dispatch context also carries the harness's own markers: `_prState` /
 * `_queuedBehind` (the PR gate's snapshot, which skips the gate when present),
 * `_autonomous` / `_autonomyGates` / `_stage` (an autonomy stage's cleared
 * approval gates), `_senderIsBot`, `triggerActorType`, `taskId` (the
 * workspace key), `sandboxProfile`, `piConfig`, … Those are set only by the
 * routes that decided them (the router, the dashboard board and PR retry, the
 * cron runner), which call `dispatchWorkflow` directly. An `/api/run` caller
 * gets this allowlist and nothing else; every other key is dropped at the
 * entry, before any gate reads the context.
 */
export const API_RUN_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "repo",
  "issueNumber",
  "prNumber",
  "sender",
  "title",
  "body",
  "issueTitle",
  "issueBody",
  "commentBody",
  "labels",
  "prePopulateBranch",
  // dependabot-ci-fix's summons reason (`checks-failing` / `behind`).
  "reason",
]);

/** The caller's context, less every key outside {@link API_RUN_CONTEXT_KEYS}; `dropped` names them. */
export function externalRunContext(raw: unknown): { context: Record<string, unknown>; dropped: string[] } {
  const context: Record<string, unknown> = {};
  const dropped: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { context, dropped };
  for (const [k, v] of Object.entries(raw)) {
    if (API_RUN_CONTEXT_KEYS.has(k)) context[k] = v;
    else dropped.push(k);
  }
  return { context, dropped };
}
