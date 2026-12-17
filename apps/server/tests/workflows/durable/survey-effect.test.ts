/**
 * pr-review's `survey-units` on the durable engine (#435 slice 13b): the app
 * effect `pr-review:survey-units` (`services.ts` `reviewEffects`) runs
 * `surveyUnitsBody` behind the executions projection. Pinned here, with a fake
 * model call and a real state db:
 *
 * - the reply cache: a second survey of the same units is a cache hit (no
 *   model call, no new key) under `cache/unit-survey/<owner>/<repo>/`;
 * - the phase writes one `executions` row (`pr-review:survey-units`, its
 *   model, session id and summed cost) and one phase entry;
 * - it succeeds on every path: no units.json degrades, it never fails.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { ExecutorConfig } from "lastlight-workflow-engine";
import { unitCacheScope, type UnitModelCall } from "#src/workflows/handlers/survey-units.js";
import { reviewEffects } from "#src/workflows/durable/services.js";
import { executionsProjection } from "#src/workflows/durable/projection.js";
import { REVIEW_SURVEY_EFFECT, type ReviewSurveyArgs } from "#src/workflows/durable/lib/review-effects.js";
import type { Json } from "lastlight-workflow-engine/durable";
import { makeTestDb } from "../../helpers/state-db.js";

const MODEL = "anthropic/claude-haiku-4-5-20251001";
const SYSTEM = "You review one unit.";
const RUN_ID = "wr-survey";

let root: string;
let config: ExecutorConfig;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "durable-survey-"));
  mkdirSync(join(root, "sandboxes", "task-1", "widgets", ".lastlight", "pr-review"), { recursive: true });
  config = {
    sandbox: "none",
    stateDir: join(root, "state"),
    sandboxDir: join(root, "sandboxes"),
    sessionsDir: join(root, "sessions"),
  } as unknown as ExecutorConfig;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function writeUnits(ids: string[]): void {
  const units = ids.map((id) => {
    const request = `UNIT SURVEY ${id}\nsource…`;
    return {
      id, kind: "symbol", file: "src/a.ts", symbol: `fn_${id}`, lines: [1, 2], language: "typescript",
      families: ["contract"], obligationIds: [`contract-o-${id}`], request, requestSha256: sha(request), truncated: false,
    };
  });
  writeFileSync(
    join(root, "sandboxes", "task-1", "widgets", ".lastlight", "pr-review", "units.json"),
    JSON.stringify({ version: 1, promptVersion: "units-v1", coverage: "full", degraded: [], units }),
  );
}

/** A fake model call answering every unit, counting calls. */
function fakeCall() {
  const calls: string[] = [];
  const fn: UnitModelCall = async (args) => {
    const id = /UNIT SURVEY (\S+)/.exec(args.request)?.[1] ?? "?";
    calls.push(id);
    return { text: `{"unitId":"${id}","answers":[],"defects":[]}`, usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 } };
  };
  return { calls, fn };
}

const vars = { owner: "acme", repo: "widgets", taskId: "task-1" } as Record<string, Json>;
const args: ReviewSurveyArgs = { phase: "survey-units", model: MODEL, variant: "", prompt: "prompts/survey-unit.md", deadlineSeconds: 600, concurrency: 4 };

async function durableSurvey(call: UnitModelCall, def: { name: string; assets?: { prompts: string[]; skills: string[] } } = { name: "pr-review" }) {
  const db = await makeTestDb();
  await db.runs.createRun({
    id: RUN_ID, workflowName: "pr-review", triggerId: "acme/widgets#7", owner: "acme", repo: "widgets", issueNumber: 7,
    currentPhase: "running", status: "running", startedAt: new Date().toISOString(),
  });
  const projection = executionsProjection({ store: db, runId: RUN_ID, workflowName: "pr-review", log: { debug() {}, info() {}, warn() {}, error() {} } as never });
  const fx = reviewEffects(
    { config, store: db, def, assets: { loadPromptTemplate: () => SYSTEM, resolveSkillPaths: () => [] }, surveyCall: call },
    { runId: RUN_ID, vars },
    (port) => projection.port(port),
  );
  const out = (await fx[REVIEW_SURVEY_EFFECT]!({
    runId: RUN_ID, input: { vars, options: {} }, step: "survey-units", args: args as unknown as Json, signal: new AbortController().signal,
  })) as { success: boolean; output: string; costUsd: number };
  const rows = await db.executions.getExecutionsForWorkflowRun(RUN_ID, "acme/widgets#7", "pr-review");
  const run = await db.runs.getRun(RUN_ID);
  return { out, rows, run };
}

const cacheFiles = () => {
  const dir = join(root, "state", "blobs", "cache", "unit-survey", ...unitCacheScope("acme", "widgets").split("/"));
  return readdirSync(dir).sort();
};

describe("durable survey-units effect", () => {
  it("a miss asks every unit; the row, cost, session and phase entry come from the projection", async () => {
    writeUnits(["u-001", "u-002"]);
    const call = fakeCall();
    const { out, rows, run } = await durableSurvey(call.fn);
    expect(out.success).toBe(true);
    expect(call.calls.sort()).toEqual(["u-001", "u-002"]);
    expect(out.costUsd).toBeCloseTo(0.02);
    const [row] = rows;
    expect(rows).toHaveLength(1);
    expect(row).toMatchObject({ skill: "pr-review:survey-units", success: true, model: MODEL });
    expect(row!.sessionId).toBeTruthy();
    expect(row!.costUsd).toBeCloseTo(0.02);
    expect(run?.phaseHistory.map((p) => [p.phase, p.success])).toEqual([["survey-units", true]]);
  });

  it("a second survey of the same units is answered from the cache (same keys): no model call", async () => {
    writeUnits(["u-001", "u-002"]);
    const first = fakeCall();
    expect((await durableSurvey(first.fn)).out.success).toBe(true);
    expect(first.calls).toHaveLength(2);
    const keys = cacheFiles();
    const again = fakeCall();
    const { out, rows } = await durableSurvey(again.fn);
    expect(again.calls).toEqual([]);
    expect(out.success).toBe(true);
    expect(rows[0]!.costUsd ?? 0).toBe(0);
    // Nothing new was written: the second survey looked up exactly the first one's keys.
    expect(cacheFiles()).toEqual(keys);
  });

  it("refuses a prompt the workflow does not declare in its assets (decision 9), instead of degrading", async () => {
    writeUnits(["u-001"]);
    const call = fakeCall();
    await expect(
      durableSurvey(call.fn, { name: "pr-review", assets: { prompts: ["prompts/review.md"], skills: [] } }),
    ).rejects.toThrow('workflow "pr-review" step "survey-units" uses prompt "prompts/survey-unit.md", which is not declared');
    expect(call.calls).toEqual([]);
  });

  it("degrades, never fails: no units.json is a succeeded phase with a loud summary and no call", async () => {
    const call = fakeCall();
    const { out, rows } = await durableSurvey(call.fn);
    expect(out.success).toBe(true);
    expect(out.output).toMatch(/SURVEY DEGRADED/);
    expect(call.calls).toEqual([]);
    expect(rows[0]).toMatchObject({ skill: "pr-review:survey-units", success: true });
  });
});
