import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StateDb } from "#src/state/db.js";
import { SessionLog, transcriptRelativePath } from "#src/session-log.js";
import { SessionReader, sessionTypeForSkill } from "#src/admin/sessions.js";
import { makeTestDb } from "../helpers/state-db.js";

/**
 * The workflow "Sessions" tab is LISTED from the `executions` ledger and READ
 * from disk through each row's `transcript_path`.
 *
 * It used to walk the whole transcript tree (`readdirSync` + `statSync` of every
 * file) and parse hundreds of transcripts on every 3 s stream tick. With ~39k
 * transcripts in ~700 project dirs that pinned the agent's event loop — `/health`
 * took 11 s. The guard at the bottom pins that listing touches the filesystem
 * not at all, however many transcripts exist.
 */

let db: StateDb;
let home: string;
let log: SessionLog;

beforeEach(async () => {
  db = await makeTestDb();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ll-sessions-"));
  fs.mkdirSync(path.join(home, "projects"), { recursive: true });
  log = new SessionLog(home);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

/** Write a transcript the way the shim does: `projects/<slug>/<id>.jsonl`. */
function writeTranscript(slug: string, id: string, text = `hello from ${id}`): string {
  const dir = path.join(home, "projects", slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.jsonl`),
    [
      { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "go" } },
      { type: "assistant", timestamp: "2026-12-01T10:00:01.000Z", message: { role: "assistant", content: text } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  return transcriptRelativePath(slug, id);
}

/** Record one phase on the ledger, as `runLedgeredPhase` does. */
async function recordPhase(opts: {
  exec: string;
  session: string;
  skill?: string;
  startedAt: string;
  /** Defaults to a recorded path; `null` = a legacy row with none. */
  transcriptPath?: string | null;
  finished?: boolean;
  owner?: string;
  repo?: string;
  model?: string;
  output?: string;
  turns?: number;
}): Promise<void> {
  await db.executions.recordStart({
    id: opts.exec,
    triggerType: "webhook",
    triggerId: "nearform/lastlight#1",
    skill: opts.skill ?? "build:architect",
    owner: opts.owner,
    repo: opts.repo,
    startedAt: opts.startedAt,
    model: opts.model,
  });
  const transcriptPath = opts.transcriptPath === undefined
    ? transcriptRelativePath("-home-agent-workspace", opts.session)
    : opts.transcriptPath ?? undefined;
  await db.executions.recordSessionId(opts.exec, opts.session, transcriptPath);
  if (opts.output) await db.executions.recordOutputText(opts.exec, opts.output);
  if (opts.finished !== false) {
    await db.executions.recordFinish(opts.exec, { success: true, turns: opts.turns ?? 3 });
  }
}

describe("SessionReader.listSessions — from the ledger", () => {
  it("lists newest-first, one entry per session, chat excluded", async () => {
    await recordPhase({ exec: "e1", session: "old", startedAt: "2026-12-01T09:00:00.000Z" });
    await recordPhase({ exec: "e2", session: "new", startedAt: "2026-12-01T11:00:00.000Z" });
    await recordPhase({ exec: "e3", session: "mid", startedAt: "2026-12-01T10:00:00.000Z" });
    // A resumed phase re-recording the same session collapses to one entry.
    await recordPhase({ exec: "e4", session: "mid", startedAt: "2026-12-01T10:30:00.000Z" });
    await recordPhase({ exec: "e5", session: "chat-1", skill: "chat", startedAt: "2026-12-01T12:00:00.000Z" });

    const reader = new SessionReader(log, db.executions);
    expect((await reader.listSessions(10)).map((s) => s.id)).toEqual(["new", "mid", "old"]);
    expect((await reader.listSessions(2)).map((s) => s.id)).toEqual(["new", "mid"]);
  });

  it("fills the list when sessions span several rows each", async () => {
    // A resumed session writes a row per attempt; a fixed over-fetch then
    // under-filled (300 sessions × 3 rows, limit 200 → 134).
    let n = 0;
    for (let s = 0; s < 300; s++) {
      for (let r = 0; r < 3; r++) {
        await recordPhase({
          exec: `e-${s}-${r}`,
          session: `s-${s}`,
          startedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n++)).toISOString(),
        });
      }
    }
    const list = await new SessionReader(log, db.executions).listSessions(200);
    expect(list).toHaveLength(200);
    expect(new Set(list.map((s) => s.id)).size).toBe(200);
  });

  it("omits a session with no recorded transcript — it would 404 when opened", async () => {
    await recordPhase({ exec: "e1", session: "with", startedAt: "2026-12-01T09:00:00.000Z" });
    await recordPhase({ exec: "e2", session: "without", startedAt: "2026-12-01T10:00:00.000Z", transcriptPath: null });
    expect((await new SessionReader(log, db.executions).listSessions(10)).map((s) => s.id)).toEqual(["with"]);
  });

  it("carries type, repo, model, preview and running state straight off the row", async () => {
    await recordPhase({
      exec: "e1",
      session: "s1",
      skill: "pr-review:review",
      startedAt: "2026-12-01T10:00:00.000Z",
      owner: "nearform",
      repo: "lastlight",
      model: "anthropic/claude-sonnet",
      output: "Looks good to me.",
      turns: 7,
    });
    await recordPhase({ exec: "e2", session: "s2", startedAt: "2026-12-01T11:00:00.000Z", finished: false });

    const [running, done] = await new SessionReader(log, db.executions).listSessions(10);
    expect(done).toMatchObject({
      id: "s1",
      sessionType: "review",
      repo: "nearform/lastlight",
      model: "anthropic/claude-sonnet",
      last_assistant_content: "Looks good to me.",
      message_count: 7,
      running: false,
    });
    expect(done!.last_message_at).not.toBeNull();
    expect(running).toMatchObject({ id: "s2", running: true, last_message_at: null });
  });
});

describe("SessionReader — opening one session", () => {
  it("reads through the recorded transcript_path", async () => {
    const rel = writeTranscript("-home-agent-workspace-lastlight", "s1", "the architect's plan");
    await recordPhase({ exec: "e1", session: "s1", startedAt: "2026-12-01T10:00:00.000Z", transcriptPath: rel });

    const reader = new SessionReader(log, db.executions);
    expect(await reader.exists("s1")).toBe(true);
    expect(await reader.getFilePath("s1")).toBe(path.join(home, "projects", rel));
    const msgs = (await reader.read("s1")).map((m) => m.msg);
    expect(msgs.some((m) => m.content === "the architect's plan")).toBe(true);
  });

  it("finds a legacy row's transcript once, then records the path", async () => {
    writeTranscript("-app-data-sandboxes-task-9-lastlight", "legacy");
    await recordPhase({ exec: "e1", session: "legacy", startedAt: "2026-12-01T10:00:00.000Z", transcriptPath: null });
    expect((await db.executions.sessionById("legacy"))?.transcriptPath).toBeNull();

    const reader = new SessionReader(log, db.executions);
    expect(await reader.exists("legacy")).toBe(true);
    expect((await db.executions.sessionById("legacy"))?.transcriptPath).toBe(
      "-app-data-sandboxes-task-9-lastlight/legacy.jsonl",
    );
  });

  it("does not know a session the ledger never recorded", async () => {
    writeTranscript("-home-agent-workspace", "orphan");
    const reader = new SessionReader(log, db.executions);
    expect(await reader.exists("orphan")).toBe(false);
    expect(await reader.getSessionMeta("orphan")).toBeNull();
  });
});

describe("SessionReader — no filesystem walk on the hot path", () => {
  it("lists without touching the filesystem, and opens a session with one existence check", async () => {
    // The production shape: many project dirs, many transcripts each.
    let n = 0;
    for (let d = 0; d < 50; d++) {
      for (let s = 0; s < 6; s++) {
        const id = `s-${d}-${s}`;
        const rel = writeTranscript(`-app-data-sandboxes-task-${d}-repo`, id);
        await recordPhase({
          exec: `e-${n}`,
          session: id,
          startedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n++)).toISOString(),
          transcriptPath: rel,
        });
      }
    }
    const reader = new SessionReader(log, db.executions);
    const readdir = vi.spyOn(fs, "readdirSync");
    const stat = vi.spyOn(fs, "statSync");
    const exists = vi.spyOn(fs, "existsSync");

    expect(await reader.listSessions(200)).toHaveLength(200);
    expect(readdir).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();

    expect(await reader.getFilePath("s-3-2")).toBeTruthy();
    expect(readdir).not.toHaveBeenCalled();
    expect(exists).toHaveBeenCalledTimes(1);
  });
});

describe("sessionTypeForSkill", () => {
  it("maps the ledger's real skill keys onto the dashboard's session types", () => {
    expect(sessionTypeForSkill("build:guardrails")).toBe("guardrails");
    expect(sessionTypeForSkill("build:guardrails_gate")).toBe("guardrails");
    expect(sessionTypeForSkill("build:architect")).toBe("architect");
    expect(sessionTypeForSkill("build:executor")).toBe("executor");
    expect(sessionTypeForSkill("build:reviewer")).toBe("reviewer");
    expect(sessionTypeForSkill("build:fix_1")).toBe("fix");
    expect(sessionTypeForSkill("build:pr")).toBe("pr");
    expect(sessionTypeForSkill("pr-review:site-review_branch_site-001")).toBe("review");
    expect(sessionTypeForSkill("pr-review:facts")).toBe("review");
    expect(sessionTypeForSkill("issue-triage:triage")).toBe("triage");
    expect(sessionTypeForSkill("repo-health")).toBe("health");
    expect(sessionTypeForSkill("answer:answer")).toBe("agent");
  });
});
