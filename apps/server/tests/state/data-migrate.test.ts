/**
 * The sqlite → postgres data migration.
 *
 * Hermetic: the target is PGlite (real Postgres, compiled to WASM), so the part
 * that actually needs proving runs in the ordinary test command — that a row
 * read through the SQLite schema can be written through the Postgres one
 * UNCHANGED. Three column mappings differ between the dialects and each fails
 * in its own direction:
 *
 * | column | sqlite | postgres | what a bad copy does |
 * |---|---|---|---|
 * | `executions.success` | `0/1` integer | real `boolean` | writes `1` into a boolean → error, or silently wrong |
 * | `workflow_runs.context` | JSON text | `jsonb` | double-encodes, or `JSON.parse`s an object |
 * | `messaging_messages.id` | AUTOINCREMENT | GENERATED ALWAYS | rejects the explicit id outright |
 *
 * The row-count verification inside `copyStateData` would catch none of those —
 * they are value bugs, not row bugs — so the assertions here read the values
 * back rather than counting.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

import { drizzle } from "drizzle-orm/pglite";
import { BackendDrizzlePg, BackendDrizzleSqlite } from "openworkflow-drizzle";
import { asStateClient, tablesOf } from "#src/state/client.js";
import { StateDb } from "#src/state/db.js";
import * as pgSchema from "#src/state/schema/pg.js";
import * as sqliteSchema from "#src/state/schema/sqlite.js";
import {
  TABLE_ORDER,
  assertCoversEveryTable,
  copyStateData,
  type MigrateProgress,
} from "#src/state/data-migrate.js";
import { makeTestDb } from "../helpers/state-db.js";
import { migratedPglite } from "../helpers/pglite.js";

/**
 * Every test below stands up TWO databases (a temp-file SQLite and a PGlite
 * instance, each migrated) and copies between them. That comfortably exceeds
 * vitest's 5s default on a loaded CI runner — it did, on this file's first run
 * — while taking ~0.5s on a warm laptop, so the default made it a machine-speed
 * coin flip rather than a real assertion about the code.
 */
const DB_TEST_TIMEOUT_MS = 30_000;

/** The file's migrated PGlite, reset for this test (`../helpers/pglite.ts`). */
async function makePgTarget(): Promise<StateDb> {
  const client = asStateClient(drizzle(await migratedPglite(), { schema: pgSchema }));
  return StateDb.fromClient(client, "postgres");
}

/**
 * At least one row in every one of the fifteen tables.
 *
 * Written straight through the schema rather than through the store APIs on
 * purpose: the migration's job is to move whatever is in the database, not
 * whatever the current stores would have put there, and a real `lastlight.db`
 * has rows written by every version that ever ran. The awkward values are
 * deliberate — a `false` boolean (not just `true`, which survives a `1`
 * coercion), a tri-state NULL, nested JSON, and a non-ASCII string.
 */
async function seed(db: StateDb): Promise<void> {
  const now = new Date().toISOString();
  const t = tablesOf(db.client);
  const c = db.client;

  await c.insert(t.workflowRuns).values({
    id: "run-1",
    workflowName: "build",
    triggerId: "acme/widgets#7",
    owner: "acme",
    repo: "widgets",
    issueNumber: 7,
    currentPhase: "architect",
    phaseHistory: [{ phase: "architect", status: "completed", at: now }] as never,
    status: "running",
    context: { plan: { steps: ["a", "b"] }, depth: 3, flag: false, note: "café ☕" },
    startedAt: now,
    // Non-null so the sqlite→pg copy actually moves the #519 admission clock.
    enqueuedAt: now,
    updatedAt: now,
    restartCount: 0,
    // The #435 durable columns — non-default values, so the copy moves them
    // rather than letting each side's default stand in. `wakeData` is JSON.
    notBefore: now,
    admitPriority: 2,
    durableRunId: "ow-run-1",
    wakeSignal: "lastlight:approval:run-1:post_architect",
    wakeData: { approved: true, by: "café" },
    engineVersion: "openworkflow@0.12.0",
  });

  await c.insert(t.executions).values([
    {
      id: "exec-ok",
      triggerType: "webhook",
      triggerId: "acme/widgets#7",
      skill: "build",
      owner: "acme",
      repo: "widgets",
      issueNumber: 7,
      startedAt: now,
      finishedAt: now,
      success: true,
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 1.25,
      workflowRunId: "run-1",
      extensionStatus: { github: { enabled: true } } as never,
    },
    {
      // `consecutiveFailures()` reads `success === false`, so a copy that
      // turned this into `true` would turn every cron-failure alert off.
      id: "exec-bad",
      triggerType: "cron",
      triggerId: "acme/widgets",
      skill: "review",
      startedAt: now,
      finishedAt: now,
      success: false,
      error: "boom",
    },
    // Still in flight — the tri-state NULL must stay NULL, not become `false`.
    { id: "exec-running", triggerType: "chat", triggerId: "thread-1", skill: "chat", startedAt: now },
  ]);

  await c.insert(t.workflowApprovals).values({
    id: "appr-1",
    workflowRunId: "run-1",
    gate: "post_architect",
    summary: "Ship it?",
    status: "pending",
    requestedBy: "cliftonc",
    messageError: "Jira refused the comment (400)",
    createdAt: now,
  });

  await c.insert(t.cronOverrides).values({
    name: "cron-review",
    enabled: false,
    schedule: "0 * * * *",
    updatedAt: now,
    updatedBy: "op",
  });
  await c.insert(t.workflowOverrides).values({
    name: "pr-review",
    enabled: false,
    updatedAt: now,
    updatedBy: "op",
  });
  await c.insert(t.cronRuns).values({
    id: "cron-1",
    cronName: "cron-review",
    workflow: "pr-review",
    source: "schedule",
    startedAt: now,
    status: "running",
  });

  await c.insert(t.users).values({
    id: "user-1",
    githubId: 42,
    login: "cliftonc",
    name: "Clifton",
    email: "c@example.com",
    avatarUrl: "https://example.com/a.png",
    slackUserId: "U123",
    isBlocked: false,
    emailIsPlaceholder: false,
    createdAt: now,
    updatedAt: now,
  });

  // The three composite-PK team tables + the sync marker.
  await c.insert(t.githubTeams).values({
    org: "acme",
    slug: "core",
    name: "Core",
    reposSyncedAt: now,
    truncated: false,
  });
  await c.insert(t.githubTeamRepos).values({ org: "acme", teamSlug: "core", repo: "acme/widgets" });
  await c.insert(t.githubTeamMembers).values({ org: "acme", teamSlug: "core", login: "cliftonc" });
  await c.insert(t.githubVisibilitySync).values({ login: "cliftonc", syncedAt: now, status: "ok" });

  await c.insert(t.feedbackAnchors).values({
    id: "anchor-1",
    source: "slack",
    kind: "message",
    externalId: "1700000000.0001",
    channel: "C123",
    owner: "acme",
    repo: "widgets",
    issueNumber: 7,
    workflowRunId: "run-1",
    workflowName: "build",
    createdAt: now,
  });
  await c.insert(t.feedbackSignals).values({
    id: "signal-1",
    anchorId: "anchor-1",
    source: "slack",
    workflowRunId: "run-1",
    workflowName: "build",
    emoji: "+1",
    score: 1,
    sentiment: "positive",
    reactor: "U123",
    observedAt: now,
  });

  // The audit stream (issue #206). `detail` is text→jsonb, so it is a second
  // instance of the mapping `executions.extension_status` covers — and the row
  // with no detail proves NULL survives as NULL rather than as `"null"`.
  await c.insert(t.activityLog).values([
    {
      id: "act-1",
      createdAt: now,
      actorLogin: "cliftonc",
      actorType: "github",
      action: "cron.toggle",
      targetType: "cron",
      targetId: "cron-review",
      outcome: "ok",
      detail: { enabled: false, note: "café ☕" },
    },
    {
      id: "act-2",
      createdAt: now,
      action: "login",
      outcome: "denied",
    },
  ]);

  // The one foreign key in the schema — and the one generated id.
  await c.insert(t.messagingSessions).values({
    id: "sess-1",
    platform: "slack",
    channelId: "C123",
    threadId: "1700000000.0001",
    userId: "U123",
    agentSessionId: "agent-1",
    createdAt: now,
    lastActivityAt: now,
    messageCount: 2,
    active: true,
  });
  await c.insert(t.messagingMessages).values([
    { sessionId: "sess-1", role: "user", content: "hello", timestamp: now },
    { sessionId: "sess-1", role: "assistant", content: "hi ☕", timestamp: now },
  ]);
}

describe("data-migrate", () => {
  it("covers every table in the schema", () => {
    // The guard that stops a table being silently left behind. It checks BOTH
    // directions — a schema export missing from TABLE_ORDER, and a TABLE_ORDER
    // entry no longer in the schema — so a hardcoded count would add nothing
    // beyond an edit on every table added.
    expect(() => assertCoversEveryTable()).not.toThrow();
    expect(TABLE_ORDER.length).toBeGreaterThan(0);
  });

  it("orders messaging_sessions before messaging_messages (the only FK)", () => {
    const keys = TABLE_ORDER.map((t) => t.key);
    expect(keys.indexOf("messagingSessions")).toBeLessThan(keys.indexOf("messagingMessages"));
  });

  it("copies every row and every value across the dialect boundary", async () => {
    const source = await makeTestDb();
    await seed(source);
    const target = await makePgTarget();

    const events: MigrateProgress[] = [];
    const result = await copyStateData(source, target, {
      batchSize: 2,
      onProgress: (e) => events.push(e),
    });

    // Row counts first — the cheap half. Compared against TABLE_ORDER rather
    // than a literal: the copy visits exactly those tables by construction, so
    // a number here would only restate it.
    expect(result.tables).toHaveLength(TABLE_ORDER.length);
    expect(result.totalRows).toBeGreaterThan(0);
    for (const t of result.tables) expect(t.target).toBe(t.source);
    expect(events.at(-1)).toMatchObject({ type: "done", totalRows: result.totalRows });

    // Read the target back through its OWN schema objects, so the assertions
    // exercise the Postgres value mapping rather than a store's massaging.
    const dst = tablesOf(target.client);
    const execs = Object.fromEntries(
      (await target.client.select().from(dst.executions)).map((r) => [r.id, r]),
    );

    // Booleans: `false` must arrive as `false`, not `0` and not `true`.
    expect(execs["exec-bad"].success).toBe(false);
    expect(execs["exec-bad"].error).toBe("boom");
    expect(execs["exec-ok"].success).toBe(true);
    // The tri-state NULL survives as "still running", not as a failure.
    expect(execs["exec-running"].success).toBeNull();
    // `real` → `double precision`, the only float in the schema.
    expect(execs["exec-ok"].costUsd).toBeCloseTo(1.25);
    // JSON text → jsonb on a nullable column, and NULL where there was none.
    expect(execs["exec-ok"].extensionStatus).toEqual({ github: { enabled: true } });
    expect(execs["exec-bad"].extensionStatus).toBeNull();

    // The booleans the stores actually gate on.
    expect(await target.isWorkflowEnabled("pr-review")).toBe(false);
    expect((await target.getCronOverride("cron-review"))?.enabled).toBe(false);

    // JSON → jsonb: nested, with a non-ASCII string and a nested `false`.
    const [run] = await target.client.select().from(dst.workflowRuns);
    expect(run.context).toEqual({
      plan: { steps: ["a", "b"] },
      depth: 3,
      flag: false,
      note: "café ☕",
    });
    expect(run.phaseHistory).toHaveLength(1);
    // The #435 durable columns, JSON included.
    expect(run).toMatchObject({
      admitPriority: 2,
      durableRunId: "ow-run-1",
      wakeSignal: "lastlight:approval:run-1:post_architect",
      wakeData: { approved: true, by: "café" },
      engineVersion: "openworkflow@0.12.0",
    });
    expect(run.notBefore).toBeTypeOf("string");

    // Composite-PK tables and the feedback pair.
    const [team] = await target.client.select().from(dst.githubTeams);
    expect(team).toMatchObject({ org: "acme", slug: "core", truncated: false });
    expect(await target.client.select().from(dst.githubTeamMembers)).toHaveLength(1);
    const [signal] = await target.client.select().from(dst.feedbackSignals);
    expect(signal).toMatchObject({ anchorId: "anchor-1", score: 1, emoji: "+1" });

    // The audit stream's own text→jsonb column, and its NULL sibling.
    const activity = Object.fromEntries(
      (await target.client.select().from(dst.activityLog)).map((r) => [r.id, r]),
    );
    expect(activity["act-1"].detail).toEqual({ enabled: false, note: "café ☕" });
    expect(activity["act-1"].actorType).toBe("github");
    expect(activity["act-2"].detail).toBeNull();
    expect(activity["act-2"].actorLogin).toBeNull();

    // The generated id: Postgres assigns its own (GENERATED ALWAYS rejects an
    // explicit one), and nothing references it — but the ORDER must survive,
    // because a thread reads back as its message sequence.
    const messages = await target.client
      .select()
      .from(dst.messagingMessages)
      .orderBy(dst.messagingMessages.id);
    expect(messages.map((m) => m.content)).toEqual(["hello", "hi ☕"]);
    expect(messages[0].id).toBeTypeOf("number");
  }, DB_TEST_TIMEOUT_MS);

  it("refuses a non-empty target unless truncate is passed", async () => {
    const source = await makeTestDb();
    await seed(source);
    const target = await makePgTarget();
    await copyStateData(source, target, {});

    // Second run into the same target: primary keys would collide half-way
    // through and leave an interleaved mess, so it must not start at all.
    await expect(copyStateData(source, target, {})).rejects.toThrow(/not empty/i);

    // …and with --truncate it is a clean re-run, not a duplicate.
    const again = await copyStateData(source, target, { truncate: true });
    for (const t of again.tables) expect(t.target).toBe(t.source);
  }, DB_TEST_TIMEOUT_MS);

  it("moves OpenWorkflow's state so its own Postgres backend reads back what the SQLite one wrote", async () => {
    // Written through OpenWorkflow's real SQLite backend, not by hand, so the
    // rows carry exactly the encodings it uses (ISO text, JSON text); read back
    // through its real Postgres backend, which sees `timestamptz` / `jsonb`.
    // Equality of the two backends' domain objects is the claim that matters.
    const source = await makeTestDb();
    const sqliteOw = new BackendDrizzleSqlite({
      db: source.client as never,
      tables: {
        workflowRuns: sqliteSchema.owWorkflowRuns,
        stepAttempts: sqliteSchema.owStepAttempts,
        workflowSignals: sqliteSchema.owWorkflowSignals,
        workflowSchedules: sqliteSchema.owWorkflowSchedules,
      },
    });
    const parent = await sqliteOw.createWorkflowRun({
      workflowName: "build",
      version: "1",
      idempotencyKey: "wr:run-1",
      config: { retry: { attempts: 2 } },
      context: null,
      input: { vars: { issue: 7 }, options: { note: "café ☕", flag: false } },
      parentStepAttemptNamespaceId: null,
      parentStepAttemptId: null,
      availableAt: null,
      deadlineAt: new Date("2030-01-01T00:00:00.123Z"),
    });
    await sqliteOw.claimWorkflowRun({ workerId: "w1", leaseDurationMs: 60_000 });
    const step = await sqliteOw.createStepAttempt({
      workflowRunId: parent.id,
      workerId: "w1",
      stepName: "architect",
      kind: "function",
      config: {},
      context: null,
    });
    await sqliteOw.completeStepAttempt({
      workflowRunId: parent.id,
      stepAttemptId: step.id,
      workerId: "w1",
      output: { plan: ["a", "b"], blocked: false },
    });
    // A child run whose parent is a step attempt of the run above: the FK
    // cycle data-migrate fills in on its second pass.
    const childStep = await sqliteOw.createStepAttempt({
      workflowRunId: parent.id,
      workerId: "w1",
      stepName: "child",
      kind: "workflow",
      config: {},
      context: null,
    });
    const child = await sqliteOw.createWorkflowRun({
      workflowName: "triage",
      version: "1",
      idempotencyKey: null,
      config: {},
      context: null,
      input: null,
      parentStepAttemptNamespaceId: childStep.namespaceId,
      parentStepAttemptId: childStep.id,
      availableAt: null,
      deadlineAt: null,
    });
    await sqliteOw.setStepAttemptChildWorkflowRun({
      workflowRunId: parent.id,
      stepAttemptId: childStep.id,
      workerId: "w1",
      childWorkflowRunNamespaceId: child.namespaceId,
      childWorkflowRunId: child.id,
    });
    // The two tables the backend API can't fill without a live worker, by hand
    // in its encodings.
    const at = "2026-12-13T10:00:00.456Z";
    await source.client.insert(sqliteSchema.owWorkflowSignals).values({
      namespaceId: "default",
      id: "sig-1",
      signal: "lastlight:approval:run-1:post_architect",
      data: JSON.stringify({ decision: "approved" }),
      workflowRunId: parent.id,
      stepAttemptId: step.id,
      createdAt: at,
    });
    await source.client.insert(sqliteSchema.owWorkflowSchedules).values({
      namespaceId: "default",
      id: "sched-1",
      workflowName: "health",
      input: JSON.stringify({ repos: ["acme/widgets"] }),
      cron: "0 9 * * 1",
      timezone: "UTC",
      nextRunAt: at,
      createdAt: at,
      updatedAt: at,
    });

    const target = await makePgTarget();
    const result = await copyStateData(source, target, {});
    for (const t of result.tables) expect(t.target).toBe(t.source);

    const pgOw = new BackendDrizzlePg({
      db: target.client as never,
      tables: {
        workflowRuns: pgSchema.owWorkflowRuns,
        stepAttempts: pgSchema.owStepAttempts,
        workflowSignals: pgSchema.owWorkflowSignals,
        workflowSchedules: pgSchema.owWorkflowSchedules,
      },
    });
    for (const id of [parent.id, child.id]) {
      const before = await sqliteOw.getWorkflowRun({ workflowRunId: id });
      expect(await pgOw.getWorkflowRun({ workflowRunId: id })).toEqual(before);
    }
    expect((await pgOw.getWorkflowRun({ workflowRunId: child.id }))!.parentStepAttemptId).toBe(childStep.id);
    expect(await pgOw.listStepAttempts({ workflowRunId: parent.id })).toEqual(
      await sqliteOw.listStepAttempts({ workflowRunId: parent.id }),
    );

    const [signal] = await target.client.select().from(pgSchema.owWorkflowSignals);
    expect(signal.data).toEqual({ decision: "approved" });
    expect(signal.createdAt).toEqual(new Date(at));
    const [schedule] = await target.client.select().from(pgSchema.owWorkflowSchedules);
    expect(schedule.input).toEqual({ repos: ["acme/widgets"] });
    expect(schedule.nextRunAt).toEqual(new Date(at));
  }, DB_TEST_TIMEOUT_MS);

  it("dry-run counts without writing", async () => {
    const source = await makeTestDb();
    await seed(source);
    const target = await makePgTarget();

    const result = await copyStateData(source, target, { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.tables.find((t) => t.table === "executions")?.source).toBe(3);
    expect(result.totalRows).toBe(0);
    expect(await target.client.select().from(tablesOf(target.client).executions)).toHaveLength(0);
  }, DB_TEST_TIMEOUT_MS);

  it("refuses to run in the wrong direction", async () => {
    const pg = await makePgTarget();
    const sqlite = await makeTestDb();
    await expect(copyStateData(pg, sqlite, {})).rejects.toThrow(/Source must be a SQLite/i);
    await expect(copyStateData(sqlite, sqlite, {})).rejects.toThrow(/Target must be a Postgres/i);
  }, DB_TEST_TIMEOUT_MS);

  it("batches without skipping or repeating rows", async () => {
    const source = await makeTestDb();
    const now = new Date().toISOString();
    // 25 rows over a batch size of 4 — a size that divides unevenly, so an
    // off-by-one in the LIMIT/OFFSET walk shows up as a short final batch.
    const st = tablesOf(source.client);
    for (let i = 0; i < 25; i++) {
      await source.client.insert(st.executions).values({
        id: `e-${String(i).padStart(3, "0")}`,
        triggerType: "webhook",
        triggerId: "acme/widgets#1",
        skill: "build",
        startedAt: now,
      });
    }
    const target = await makePgTarget();
    const result = await copyStateData(source, target, { batchSize: 4 });
    const executions = result.tables.find((t) => t.table === "executions")!;
    expect(executions).toMatchObject({ source: 25, copied: 25, target: 25 });
    const ids = (await target.client.select().from(tablesOf(target.client).executions)).map(
      (e) => e.id,
    );
    // Distinctness is the real assertion: an off-by-one in the OFFSET walk
    // shows up as a repeated row, which the counts alone would still pass.
    expect(new Set(ids).size).toBe(25);
  }, DB_TEST_TIMEOUT_MS);
});
