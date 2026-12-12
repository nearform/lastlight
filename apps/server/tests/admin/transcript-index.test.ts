import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StateDb } from "#src/state/db.js";
import { SessionLog } from "#src/session-log.js";
import { indexTranscripts } from "#src/admin/transcript-index.js";
import { makeTestDb } from "../helpers/state-db.js";

let db: StateDb;
let home: string;

beforeEach(async () => {
  db = await makeTestDb();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ll-tindex-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function file(slug: string, id: string) {
  fs.mkdirSync(path.join(home, "projects", slug), { recursive: true });
  fs.writeFileSync(path.join(home, "projects", slug, `${id}.jsonl`), "{}\n");
}

async function row(exec: string, session: string, skill = "build:executor", transcriptPath?: string) {
  await db.executions.recordStart({ id: exec, triggerType: "webhook", triggerId: "o/r#1", skill, startedAt: "2026-12-01T10:00:00.000Z" });
  await db.executions.recordSessionId(exec, session, transcriptPath);
}

describe("indexTranscripts — the boot backfill", () => {
  it("records the path of every session whose file is on disk, and leaves the rest null", async () => {
    file("-app-data-sandboxes-task-1-r", "s1");
    file("-home-agent-workspace", "s2");
    await row("e1", "s1");
    await row("e2", "s2");
    await row("e3", "gone");

    expect(await indexTranscripts(db.executions, new SessionLog(home))).toEqual({ indexed: 2, unmatched: 1 });
    expect((await db.executions.sessionById("s1"))?.transcriptPath).toBe("-app-data-sandboxes-task-1-r/s1.jsonl");
    expect((await db.executions.sessionById("s2"))?.transcriptPath).toBe("-home-agent-workspace/s2.jsonl");
    expect((await db.executions.sessionById("gone"))?.transcriptPath).toBeNull();
  });

  it("indexes a transcript restored later, on the next pass", async () => {
    await row("e1", "s1");
    expect(await indexTranscripts(db.executions, new SessionLog(home))).toEqual({ indexed: 0, unmatched: 1 });
    file("-home-agent-workspace", "s1"); // un-archived
    expect(await indexTranscripts(db.executions, new SessionLog(home))).toEqual({ indexed: 1, unmatched: 0 });
  });

  it("does not list the transcript tree when nothing is missing", async () => {
    await row("e1", "s1", "build:executor", "-home-agent-workspace/s1.jsonl");
    await row("e2", "c1", "chat");
    let walked = false;
    const log = { indexSandboxTranscripts: async () => { walked = true; return new Map<string, string>(); } };
    expect(await indexTranscripts(db.executions, log)).toEqual({ indexed: 0, unmatched: 0 });
    expect(walked).toBe(false);
  });
});
