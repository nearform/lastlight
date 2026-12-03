import {
  SessionLog,
  transcriptRelativePath,
  type JsonlMessage,
  type SessionLogEntry,
  type SessionLogScope,
} from "../session-log.js";
import type { ExecutionStore, SessionSummary } from "../state/execution-store.js";

export type { JsonlMessage } from "../session-log.js";

export interface SessionMeta {
  id: string;
  source: string;
  /** Session type derived from the prompt content */
  sessionType: string;
  model: string | null;
  started_at: number;
  last_message_at: number | null;
  message_count: number;
  tool_call_count: number;
  conversation_message_count: number;
  last_assistant_content: string | null;
  /** Agent sub-session IDs that belong to this session */
  agentIds: string[];
  /** Messaging platform a chat session originated from ("slack" / "cli"). */
  platform?: string | null;
  /**
   * The `owner/repo` this session ran against, when we can resolve one — the
   * key the dashboard's per-repo visibility filter matches on (issue #169).
   *
   * Neither session store carries a repo natively (the fs-backed one reads
   * jsonl envelopes, the DB-backed one groups Slack threads), so both resolve
   * it from the `executions` ledger. Null is normal — a repo-less chat thread —
   * and null sessions are never filtered out.
   */
  repo?: string | null;
  /**
   * Whether the session's phase is still running, when the source knows —
   * the ledger does (`finished_at` is null). Liveness uses it ahead of the
   * recent-activity heuristic.
   */
  running?: boolean;
}

/**
 * The dashboard's session-type key (see `dashboard/src/sessionTypes.ts`) for a
 * ledger `skill` — `<workflow>:<phase>`, or a bare name for non-workflow rows.
 *
 * Read off the ledger rather than sniffed from the transcript's first prompt,
 * which is what this used to do: the skill is the authoritative name of what
 * ran, and reading it costs nothing.
 */
export function sessionTypeForSkill(skill: string): string {
  const [workflow = "", phase = ""] = skill.split(":");
  if (workflow === "pr-review") return "review";
  if (workflow === "pr-fix") return "pr-fix";
  if (workflow.includes("triage")) return "triage";
  if (workflow.includes("health")) return "health";
  if (workflow === "chat") return "chat";
  const p = phase || workflow;
  if (p.startsWith("guardrails")) return "guardrails";
  if (p.startsWith("architect")) return "architect";
  if (p.startsWith("executor")) return "executor";
  if (p.startsWith("reviewer")) return "reviewer";
  if (p.startsWith("fix")) return "fix";
  if (p === "pr" || p.startsWith("pr_") || p.startsWith("pr-")) return "pr";
  if (p.startsWith("resume")) return "resume";
  return "agent";
}

/**
 * Which on-disk slice of `<sessionsDir>/projects` a SessionReader exposes.
 *
 * - `sandbox`: every project dir EXCEPT `-app`. These are workflow runs that
 *   executed inside a per-task docker sandbox; they're what the "Sessions"
 *   tab has historically shown.
 * - `chat`: ONLY `-app`. These are in-process Agent SDK runs from the host
 *   harness (cwd `/app`) — primarily the chat skill responding to Slack DMs
 *   and threads. Surfaced separately so the chat stream doesn't pollute the
 *   workflow session list.
 */
export type SessionReaderScope = SessionLogScope;

/**
 * Interface implemented by every dashboard session source. Both the
 * jsonl-scanning SessionReader (sandbox runs) and the DB-backed
 * ChatSessionReader (Slack chat threads) implement this so that
 * `mountSessionRoutes` can wire either one to a route prefix without
 * caring where the data lives.
 */
export interface SessionSource {
  /**
   * The newest `limit` sessions, newest first, with their meta. One query —
   * the list must never cost a directory walk or a transcript parse per row.
   */
  listSessions(limit: number): Promise<SessionMeta[]>;
  exists(sessionId: string): Promise<boolean>;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  read(sessionId: string): Promise<Array<{ index: number; msg: JsonlMessage }>>;
  getFilePath(sessionId: string): Promise<string | null>;
  normalizeRawLine(raw: Record<string, unknown>): JsonlMessage[];
}

/**
 * The slice of the `executions` ledger a {@link SessionReader} reads. A narrow
 * port rather than the whole `StateDb`, so the reader is testable with a
 * migrated test DB or a stub alike.
 */
export type SessionLedger = Pick<
  ExecutionStore,
  "listSessions" | "sessionById" | "setTranscriptPath"
>;

/** Map a ledger {@link SessionSummary} to the dashboard's {@link SessionMeta}. */
export function metaFromSummary(s: SessionSummary): SessionMeta {
  const started = Date.parse(s.startedAt) / 1000;
  const finished = s.finishedAt ? Date.parse(s.finishedAt) / 1000 : NaN;
  return {
    id: s.sessionId,
    source: "agent",
    sessionType: sessionTypeForSkill(s.skill),
    model: s.model,
    started_at: Number.isNaN(started) ? 0 : started,
    last_message_at: Number.isNaN(finished) ? null : finished,
    // The ledger counts turns, not messages. The list shows it as a size hint;
    // nothing filters on it for this source (see `hasContent` in routes.ts).
    message_count: s.turns ?? 0,
    tool_call_count: 0,
    conversation_message_count: s.turns ?? 0,
    last_assistant_content: s.outputSnippet,
    agentIds: [],
    repo: s.repo,
    running: s.finishedAt === null,
  };
}

/**
 * The workflow "Sessions" tab: sandbox-run transcripts, LISTED from the
 * `executions` ledger and READ from disk.
 *
 * Every session the dashboard can show has a ledger row (each phase records its
 * session id there), so the list, its ordering and every field it renders come
 * from one indexed query. Only opening a session touches the filesystem — and
 * then through the row's `transcript_path`, an O(1) lookup. This replaced a
 * reader that walked the whole transcript tree and parsed hundreds of files on
 * every 3 s stream tick, which pinned the agent's event loop on a host with
 * tens of thousands of transcripts.
 */
export class SessionReader implements SessionSource {
  constructor(
    private readonly sessionLog: SessionLog,
    private readonly ledger: SessionLedger,
  ) {}

  async listSessions(limit: number): Promise<SessionMeta[]> {
    return (await this.ledger.listSessions(limit)).map(metaFromSummary);
  }

  async exists(sessionId: string): Promise<boolean> {
    return (await this.resolve(sessionId)) !== null;
  }

  async getSessionMeta(sessionId: string): Promise<SessionMeta | null> {
    const summary = await this.ledger.sessionById(sessionId);
    return summary ? metaFromSummary(summary) : null;
  }

  /**
   * Read all messages from a session, including legacy `agent-*` sidechains,
   * interleaved by timestamp.
   */
  async read(sessionId: string): Promise<Array<{ index: number; msg: JsonlMessage }>> {
    const entry = await this.resolve(sessionId);
    return entry
      ? this.sessionLog.readNormalizedEntry(entry, { includeAgents: true, skipEmptySystem: true })
      : [];
  }

  /** Get the file path for a session (needed by the tailer). */
  async getFilePath(sessionId: string): Promise<string | null> {
    return (await this.resolve(sessionId))?.filePath ?? null;
  }

  normalizeRawLine(raw: Record<string, unknown>): JsonlMessage[] {
    return this.sessionLog.normalizeLine(raw);
  }

  /**
   * Session id → its transcript. The ledger's `transcript_path` makes this one
   * point lookup. A row written before that column existed (and not yet
   * backfilled) falls back to ONE scan for this id, then records what it found
   * so the next open is direct.
   */
  private async resolve(sessionId: string): Promise<SessionLogEntry | null> {
    const summary = await this.ledger.sessionById(sessionId);
    if (!summary) return null;
    if (summary.transcriptPath) {
      const entry = this.sessionLog.entryForRelativePath(summary.transcriptPath);
      if (entry) return entry;
    }
    const found = this.sessionLog.findSession("sandbox", sessionId);
    if (found) {
      await this.ledger.setTranscriptPath(sessionId, transcriptRelativePath(found.projectSlug, found.id));
    }
    return found;
  }
}
