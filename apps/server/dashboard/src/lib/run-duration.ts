/**
 * How long a run has been (or was) working — the duration the dashboard shows in
 * the runs list and the home-page panel.
 *
 * It is anchored on the run's REAL start (`startedAt`) and NEVER on the admission
 * enqueue clock (`enqueuedAt`). That distinction is the whole point of #519: a
 * requeue (retry, k8s backpressure, or an approval admitted at the cap) re-stamps
 * only the enqueue clock, so the displayed duration must not move when a run is
 * requeued. Reading the enqueue clock here — or a backend that re-stamped
 * `startedAt` — would make a human-gated build appear to have run for seconds.
 */
export interface RunTimes {
  startedAt: string;
  finishedAt?: string | null;
  updatedAt?: string | null;
}

/** Milliseconds between two ISO timestamps, floored at 0 (never negative). */
export function elapsedMs(startIso: string, endIso: string): number {
  return Math.max(0, new Date(endIso).getTime() - new Date(startIso).getTime());
}

/**
 * The live elapsed time for a run — real start to its end, where "end" is the
 * finish for a terminal run and the last update for one still in flight. Used by
 * the runs list, which shows a duration for every run.
 */
export function liveElapsedMs(run: RunTimes): number {
  const end = run.finishedAt ?? run.updatedAt ?? run.startedAt;
  return elapsedMs(run.startedAt, end);
}

/**
 * The settled duration of a FINISHED run (null while it is still running). Used
 * by the home-page panel, which only shows a duration once a run completes.
 */
export function finishedDurationMs(run: RunTimes): number | null {
  return run.finishedAt ? elapsedMs(run.startedAt, run.finishedAt) : null;
}
