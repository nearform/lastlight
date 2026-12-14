/**
 * An idle pooled connection that dies must not take the process down.
 *
 * Both drivers' pools re-emit an idle client's error on the pool itself, and an
 * EventEmitter `'error'` with no listener throws — so without a listener a
 * Postgres restart (`57P01`) between queries is an uncaught exception.
 *
 * No server is needed: a pool connects lazily, so these pools never open a
 * socket. The error is emitted on the pool exactly as the driver does when an
 * idle client fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ error: [] as Array<{ msg: string; fields: Record<string, unknown> }> }));

vi.mock("#src/logging/logger.js", () => {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn((msg: string, fields: Record<string, unknown>) => logged.error.push({ msg, fields })),
    fatal: vi.fn(),
    child: () => log,
  };
  return { logger: () => log };
});

import { makePgClient, type PgDriver } from "#src/state/pg-client.js";

/** An unreachable URL: nothing here ever connects. */
const URL = "postgres://user:pass@127.0.0.1:1/lastlight";

/** What a server restart looks like to an idle client. */
function adminShutdown(): Error {
  return Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
}

interface EmittingPool {
  emit(event: "error", err: Error, client?: unknown): boolean;
}

const poolOf = (client: unknown): EmittingPool => (client as { $client: EmittingPool }).$client;

describe("pg-client — a pool error on an idle connection", () => {
  beforeEach(() => {
    logged.error.length = 0;
  });

  it("would crash an unwatched pool (the control: the emit really throws)", async () => {
    const pg = (await import("pg")).default;
    const bare = new pg.Pool({ connectionString: URL });
    expect(() => bare.emit("error", adminShutdown(), {})).toThrow(/administrator command/);
    await bare.end();
  });

  for (const driver of ["pg", "neon"] as PgDriver[]) {
    it(`${driver}: is logged with its code, and the process carries on`, async () => {
      const handle = await makePgClient(URL, driver, { poolMax: 1 });
      expect(() => poolOf(handle.client).emit("error", adminShutdown(), {})).not.toThrow();

      expect(logged.error).toHaveLength(1);
      expect(logged.error[0]!.fields).toMatchObject({ driver, code: "57P01" });
      expect((logged.error[0]!.fields.err as Error).message).toMatch(/administrator command/);
      await handle.close();
    });
  }
});
