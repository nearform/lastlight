/**
 * Boot backfill for `executions.transcript_path`.
 *
 * The dashboard opens a workflow session's transcript through the path recorded
 * on its ledger row, so no request ever walks the transcript tree. Rows written
 * before that column existed (and any transcript moved back from an archive)
 * have no path yet. This pass records one for every such session whose file is
 * on disk, once, in the background after the server is listening.
 *
 * Cost: one async directory listing (names only, no stat) of `projects/*` —
 * about 0.2 s for 39k transcripts — and one UPDATE per matched session, in
 * batches that yield to the event loop. A boot with nothing missing costs one
 * indexed query and returns. Rows with no file stay null, so a later boot
 * re-checks them cheaply; that is how un-archiving works: move the files back
 * and restart.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import type { ExecutionStore } from "../state/execution-store.js";
import type { SessionLog } from "../session-log.js";

export const TRANSCRIPT_INDEX_BATCH = 500;

export interface TranscriptIndexResult {
  indexed: number;
  unmatched: number;
}

export async function indexTranscripts(
  executions: Pick<ExecutionStore, "sessionIdsMissingTranscriptPath" | "setTranscriptPath">,
  sessionLog: Pick<SessionLog, "indexSandboxTranscripts">,
  log?: LoggerPort,
): Promise<TranscriptIndexResult> {
  const missing = await executions.sessionIdsMissingTranscriptPath();
  if (missing.length === 0) return { indexed: 0, unmatched: 0 };

  const onDisk = await sessionLog.indexSandboxTranscripts();
  let indexed = 0;
  let unmatched = 0;
  for (let i = 0; i < missing.length; i++) {
    const sessionId = missing[i]!;
    const rel = onDisk.get(sessionId);
    if (rel) {
      await executions.setTranscriptPath(sessionId, rel);
      indexed++;
    } else {
      unmatched++;
    }
    // Yield between batches so the dashboard and webhooks stay responsive.
    if ((i + 1) % TRANSCRIPT_INDEX_BATCH === 0) await new Promise<void>((r) => setImmediate(r));
  }
  log?.info("Indexed transcript paths", { indexed, unmatched });
  return { indexed, unmatched };
}
