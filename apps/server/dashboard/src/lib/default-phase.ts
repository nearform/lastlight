/**
 * Which phase a run's detail view opens on when nobody chose one.
 *
 * The first phase that RAN (has an execution with a session), in declaration
 * order. "First declared phase" was not enough: a durable pr-review's graph
 * opens with the whole analysis pipeline, every node skipped when analysis is
 * off, so the view landed on a skipped `triage` reading "Session not captured".
 * Before any phase has a session (executions still loading, or nothing ran yet)
 * it falls back to the first non-`context` phase (a `context` marker never has
 * a session), then to the first phase at all.
 */
export function defaultPhase(
  phases: readonly { name: string; type?: string }[],
  executions: readonly { phase: string; sessionId?: string | null }[],
): string | null {
  const ran = new Set(executions.filter((e) => e.sessionId).map((e) => e.phase));
  const substantive = phases.filter((p) => p.type !== "context");
  const pick = substantive.find((p) => ran.has(p.name)) ?? substantive[0] ?? phases[0];
  return pick?.name ?? null;
}

/**
 * The phase list {@link defaultPhase} searches when there is no declared one
 * (#435 Phase 3, slice 3: a durable run's definition is its graph, and an old
 * YAML run's definition is gone): the run's own step names, in the order they
 * started, each once.
 */
export function phasesInRunOrder(executions: readonly { phase: string; startedAt?: string }[]): { name: string }[] {
  const sorted = [...executions].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  return [...new Set(sorted.map((e) => e.phase))].map((name) => ({ name }));
}
