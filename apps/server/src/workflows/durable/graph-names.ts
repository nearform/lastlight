/**
 * Recorded step name → the name its graph node carries (#435 decision 10).
 *
 * The kernel records more steps than the graph draws, because one `ctx.*`
 * call can record several:
 *
 * - `ctx.approval(gate)` → `approval:<gate>:request`, `approval:<gate>:check`
 *   and the wait `approval:<gate>`; the node is `approval:<gate>`.
 * - `ctx.admit(key)` → `admit:<key>:park`, `admit:<key>:check`, `admit:<key>`;
 *   the node is `admit:<key>`.
 * - `ctx.agent(name)` / `ctx.bash(name)` under a usage limit or a quota-refused
 *   sandbox → the park `admit:<name>:usage-limit:<n>…` / `admit:<name>:quota:<n>…`
 *   and the retry `<name>:resume:<n>`; both belong to the step's node, `<name>`.
 *
 * The graph's `recorded=` tag options name the node after the wait, so this is
 * the one place that folds the rest back. The dashboard's run overlay and the
 * graph tests both match through it.
 */
export function graphStepName(recorded: string): string {
  const usageLimit = /^admit:(.+):(?:usage-limit|quota):\d+(?::park|:check)?$/.exec(recorded);
  if (usageLimit) return usageLimit[1]!;
  const resume = /^(.+):resume:\d+$/.exec(recorded);
  if (resume) return resume[1]!;
  const gate = /^((?:approval|admit):.+):(?:request|check|park)$/.exec(recorded);
  if (gate) return gate[1]!;
  return recorded;
}
