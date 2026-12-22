/**
 * `POST /api/run` keeps only the context keys an external caller may set: the
 * harness's own dispatch markers would otherwise skip the PR gate (`_prState`),
 * clear approval gates (`_autonomous`, `_autonomyGates`), pick the actor type
 * or the workspace key.
 */
import { describe, expect, it } from "vitest";
import { API_RUN_CONTEXT_KEYS, externalRunContext } from "#src/engine/api-run-context.js";
import { HARNESS_OWNED_VARS } from "#src/server.js";

describe("externalRunContext", () => {
  it("keeps what the CLI sends", () => {
    const cli = { repo: "acme/widgets", issueNumber: 3, prNumber: 3, sender: "cli", commentBody: "claim" };
    expect(externalRunContext(cli)).toEqual({ context: cli, dropped: [] });
  });

  it("drops every harness marker, underscore-prefixed or not", () => {
    const { context, dropped } = externalRunContext({
      repo: "acme/widgets",
      prNumber: 4,
      _prState: { headSha: "x" },
      _queuedBehind: "r1",
      _autonomous: true,
      _autonomyGates: { plan: false },
      _stage: "build",
      _senderIsBot: false,
      _explicitRequest: true,
      _triggerType: "webhook",
      triggerActorType: "cron",
      triggeredBy: "someone",
      triggerId: "slack:x",
      taskId: "other-run-workspace",
      sandboxProfile: { image: "x" },
      piConfig: {},
    });
    expect(context).toEqual({ repo: "acme/widgets", prNumber: 4 });
    expect(dropped).toHaveLength(14);
  });

  it("no key the harness owns, or any `_` key, is on the allowlist", () => {
    for (const k of API_RUN_CONTEXT_KEYS) {
      expect(k.startsWith("_")).toBe(false);
      expect(HARNESS_OWNED_VARS.has(k)).toBe(false);
    }
    for (const k of ["triggerActorType", "triggeredBy", "triggerId", "taskId"]) expect(API_RUN_CONTEXT_KEYS.has(k)).toBe(false);
  });

  it("answers an empty context for anything but an object", () => {
    for (const raw of [null, "x", 3, ["repo"]]) expect(externalRunContext(raw)).toEqual({ context: {}, dropped: [] });
  });
});
