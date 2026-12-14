/**
 * The three databases every durable-runtime test runs on (#435 Phase 1 exit
 * gate): SQLite, PGlite, and a real Postgres server.
 *
 * - `sqlite`   — a temp file via `makeTestDb()`, so the client is the real
 *                `StateDb.open` one, wrapped in the SQLite write lock.
 * - `pglite`   — the file's shared PGlite, reset per test (`migratedPglite`).
 *                One database per test.
 * - `postgres` — opt-in with `PG_INTEGRATION=1` (+ `PG_TEST_URL`): one fresh
 *                database per call, dropped after the test. CI's
 *                `pg-integration` job runs it.
 *
 * The `ow_*` tables come from the normal migrations on all three.
 */
import { afterAll, afterEach } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import { asStateClient, type StateClient } from "#src/state/client.js";
import { StateDb } from "#src/state/db.js";
import { run } from "#src/state/dialect.js";
import { makePgClient } from "#src/state/pg-client.js";
import * as pgSchema from "#src/state/schema/pg.js";
import { makeTestDb } from "../../../helpers/state-db.js";
import { migratedPglite } from "../../../helpers/pglite.js";

export type LegName = "sqlite" | "pglite" | "postgres";

export interface Leg {
  name: LegName;
  /** A fresh, migrated StateDb. At most once per test on `pglite`. */
  open(): Promise<StateDb>;
}

const pgEnabled = process.env.PG_INTEGRATION === "1";
const PG_BASE = process.env.PG_TEST_URL?.trim() || "postgres://postgres:postgres@localhost:5432/postgres";
const PG_MIGRATIONS = fileURLToPath(new URL("../../../../drizzle/pg", import.meta.url));
const urlForDatabase = (name: string): string => PG_BASE.replace(/\/[^/?]*(\?|$)/, `/${name}$1`);

let admin: { client: StateClient; close(): Promise<void> } | undefined;
const pgHandles: Array<{ close(): Promise<void> }> = [];
const pgDbs: string[] = [];
let pgSeq = 0;

async function openRealPg(): Promise<StateDb> {
  admin ??= await makePgClient(PG_BASE, "pg", { poolMax: 1 });
  const name = `ll_durable_${process.pid}_${++pgSeq}`;
  await run(admin.client, sql.raw(`CREATE DATABASE "${name}"`));
  pgDbs.push(name);
  const handle = await makePgClient(urlForDatabase(name), "pg", { poolMax: 8 });
  pgHandles.push(handle);
  await migrate(handle.client as never, { migrationsFolder: PG_MIGRATIONS });
  return StateDb.fromClient(handle.client, "postgres");
}

afterEach(async () => {
  for (const h of pgHandles.splice(0)) await h.close();
  for (const name of pgDbs.splice(0)) {
    // `pool.end()` resolves before every backend has exited, and a FORCE drop
    // then kills a closing session (an unhandled 57P01). Wait, FORCE as a fallback.
    let dropped = false;
    for (let i = 0; i < 50 && !dropped; i++) {
      dropped = await run(admin!.client, sql.raw(`DROP DATABASE IF EXISTS "${name}"`)).then(
        () => true,
        () => false,
      );
      if (!dropped) await new Promise((r) => setTimeout(r, 20));
    }
    if (!dropped) await run(admin!.client, sql.raw(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)).catch(() => {});
  }
});

afterAll(async () => {
  await admin?.close();
  admin = undefined;
});

export const LEGS: Leg[] = [
  { name: "sqlite", open: () => makeTestDb() },
  {
    name: "pglite",
    open: async () =>
      StateDb.fromClient(asStateClient(drizzle(await migratedPglite(), { schema: pgSchema })), "postgres"),
  },
  ...(pgEnabled ? [{ name: "postgres" as const, open: openRealPg }] : []),
];
