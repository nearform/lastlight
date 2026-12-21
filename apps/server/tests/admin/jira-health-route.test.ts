import { describe, it, expect } from "vitest";
import { createAdminRoutes, type AdminConfig } from "#src/admin/routes.js";
import type { StateDb } from "#src/state/db.js";
import type { SessionReader } from "#src/admin/sessions.js";
import { JiraHealth } from "#src/engine/jira/health.js";

const sessions = {} as unknown as SessionReader;
const app = (over: Partial<AdminConfig> = {}) =>
  createAdminRoutes({} as unknown as StateDb, sessions, sessions, {
    stateDir: "/tmp",
    sessionsDir: "/tmp/sessions",
    adminPassword: "", // auth off
    adminSecret: "test-secret",
    authDisabled: true,
    ...over,
  });

describe("GET /jira/health (#501 plan §11)", () => {
  it("says Jira isn't enabled when there is no health to report", async () => {
    const res = await app().fetch(new Request("http://localhost/jira/health"));
    expect(await res.json()).toEqual({ enabled: false });
  });

  it("reports the rejected-signature and rejected-token counts", async () => {
    const health = new JiraHealth(() => Date.parse("2026-12-11T10:00:00.000Z"));
    health.signatureRejected();
    health.signatureRejected();
    const res = await app({ jiraHealth: health }).fetch(new Request("http://localhost/jira/health"));
    expect(await res.json()).toEqual({
      enabled: true,
      signatureRejected: { count: 2, lastAt: "2026-12-11T10:00:00.000Z" },
      tokenRejected: { count: 0, lastAt: null },
    });
  });
});
