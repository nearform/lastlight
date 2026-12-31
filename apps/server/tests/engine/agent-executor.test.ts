import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, lstatSync, readFileSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ExecutorConfig } from "lastlight-workflow-engine";
import { finalizeFromRunResult, notesWrittenSince, reportedToolError, snapshotNotes, turnNotesDir } from "#src/engine/executors/shared.js";
import { RunResultAccumulator, stageSkillBundle, excludeFromGit, resetVerifyScript, VERIFY_SCRIPT_NAME, detectAccountError, reclassifySuccess, mapStopReason } from "#src/engine/agent-executor.js";

/**
 * A pi assistant `message_end` event carrying per-message usage. Mirrors the
 * shape lastlight receives over the JSONL stream (pi `Usage`: input / output /
 * cacheRead / cacheWrite + a nested `cost`).
 */
function assistantMessageEnd(opts: {
  text?: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost: number;
  toolCalls?: number;
  /** pi's stop reason for the turn, e.g. "length" when it hit the output cap. */
  stopReason?: string;
}): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (opts.text) content.push({ type: "text", text: opts.text });
  for (let i = 0; i < (opts.toolCalls ?? 0); i++) {
    content.push({ type: "toolCall", id: `t${i}`, name: "read", arguments: {} });
  }
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content,
      ...(opts.stopReason ? { stopReason: opts.stopReason } : {}),
      usage: {
        input: opts.input,
        output: opts.output,
        cacheRead: opts.cacheRead ?? 0,
        cacheWrite: opts.cacheWrite ?? 0,
        cost: { total: opts.cost },
      },
    },
  };
}

/** The terminal `usage_snapshot` pi synthesizes from getSessionStats(). */
function usageSnapshot(stats: {
  assistantMessages: number;
  input: number;
  output: number;
  cost: number;
}): Record<string, unknown> {
  return {
    type: "usage_snapshot",
    stats: {
      userMessages: 0,
      assistantMessages: stats.assistantMessages,
      toolCalls: 0,
      toolResults: 0,
      tokens: {
        input: stats.input,
        output: stats.output,
        cacheRead: 0,
        cacheWrite: 0,
        total: stats.input + stats.output,
      },
      cost: stats.cost,
    },
  };
}

describe("RunResultAccumulator usage accounting", () => {
  it("sums per-message usage across assistant message_end events", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed(assistantMessageEnd({ input: 100, output: 20, cost: 0.01, toolCalls: 1 }));
    acc.feed(assistantMessageEnd({ input: 200, output: 30, cacheRead: 50, cost: 0.02 }));
    acc.feed({ type: "agent_end", messages: [] });

    const stats = acc.bestStats();
    expect(stats).toBeDefined();
    expect(stats?.assistantMessages).toBe(2);
    expect(stats?.tokens.input).toBe(300);
    expect(stats?.tokens.output).toBe(50);
    expect(stats?.tokens.cacheRead).toBe(50);
    expect(stats?.tokens.total).toBe(400);
    expect(stats?.cost).toBeCloseTo(0.03, 6);
    expect(stats?.toolCalls).toBe(1);
  });

  it("prefers per-message accumulation when a compaction zeroes the snapshot", () => {
    // Simulates auto-compaction: real per-message usage streamed, but the
    // terminal snapshot recomputed from the wiped message window reports zero
    // (num_turns 0, cost 0) — the exact bug seen on the build phases.
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed(assistantMessageEnd({ input: 5000, output: 800, cacheRead: 12000, cost: 0.42 }));
    acc.feed(assistantMessageEnd({ input: 3000, output: 400, cost: 0.18 }));
    acc.feed(usageSnapshot({ assistantMessages: 0, input: 0, output: 0, cost: 0 }));
    acc.feed({ type: "agent_end", messages: [] });

    const stats = acc.bestStats();
    expect(stats?.assistantMessages).toBe(2);
    expect(stats?.tokens.input).toBe(8000);
    expect(stats?.tokens.output).toBe(1200);
    expect(stats?.tokens.cacheRead).toBe(12000);
    expect(stats?.cost).toBeCloseTo(0.6, 6);

    // build() carries the same compaction-proof stats through to ExecutionResult.
    expect(acc.build(0).stats?.cost).toBeCloseTo(0.6, 6);
  });

  it("falls back to the snapshot when no per-message usage was reported", () => {
    // A provider that doesn't populate per-message usage: assistant messages
    // exist but their usage is all-zero, so the (non-compacted) snapshot wins.
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed(assistantMessageEnd({ input: 0, output: 0, cost: 0 }));
    acc.feed(usageSnapshot({ assistantMessages: 1, input: 1234, output: 567, cost: 0.05 }));

    const stats = acc.bestStats();
    expect(stats?.tokens.input).toBe(1234);
    expect(stats?.tokens.output).toBe(567);
    expect(stats?.cost).toBeCloseTo(0.05, 6);
  });

  it("returns undefined stats when nothing was observed", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    expect(acc.bestStats()).toBeUndefined();
  });
});

describe("RunResultAccumulator extension status", () => {
  it("captures and normalizes extension_status events", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed({
      type: "extension_status",
      extension: "file-search",
      status: "configured",
      mode: "override",
      toolCount: 3,
    });
    acc.feed({
      type: "extension_status",
      extension: "github",
      status: "configured",
      profile: "repo-write",
      toolCount: 5,
    });
    acc.feed({
      type: "extension_status",
      extension: "web-search",
      status: "skipped",
      reason: "no-credentials",
    });

    const ext = acc.extensions();
    expect(ext).toEqual({
      "file-search": { status: "configured", mode: "override", toolCount: 3 },
      github: { status: "configured", toolCount: 5 },
      "web-search": { status: "skipped", reason: "no-credentials" },
    });
  });

  it("returns undefined when no extension_status events were seen", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed(assistantMessageEnd({ input: 10, output: 5, cost: 0.001 }));
    expect(acc.extensions()).toBeUndefined();
  });
});

describe("RunResultAccumulator skills status", () => {
  it("captures and normalizes the skills_status event", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed({
      type: "skills_status",
      status: "configured",
      discovered: 2,
      skills: [
        { name: "pr-review", source: "/skills/pr-review/SKILL.md", modelInvocable: true },
        { name: "issue-triage", source: "/skills/issue-triage/SKILL.md", modelInvocable: false },
      ],
      mappedPaths: ["/skills"],
      noSkills: false,
    });

    expect(acc.skills()).toEqual({
      status: "configured",
      discovered: 2,
      skills: [
        { name: "pr-review", source: "/skills/pr-review/SKILL.md", modelInvocable: true },
        { name: "issue-triage", source: "/skills/issue-triage/SKILL.md", modelInvocable: false },
      ],
      mappedPaths: ["/skills"],
      noSkills: false,
    });
  });

  it("returns undefined when no skills_status event was seen", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "session", id: "abc" });
    acc.feed(assistantMessageEnd({ input: 10, output: 5, cost: 0.001 }));
    expect(acc.skills()).toBeUndefined();
  });
});

describe("RunResultAccumulator tool errors", () => {
  it("captures the failing tool name and error text", () => {
    const acc = new RunResultAccumulator();
    acc.feed({
      type: "tool_execution_end",
      tool: "bash",
      isError: true,
      error: "insufficient_quota: You exceeded your current quota",
    });
    expect(acc.toolError()).toEqual({
      tool: "bash",
      message: "insufficient_quota: You exceeded your current quota",
    });
  });

  it("falls back to result/output when no `error` field is present", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", isError: true, result: "boom" });
    expect(acc.toolError()).toEqual({ tool: undefined, message: "boom" });
  });

  it("stringifies non-string error payloads", () => {
    const acc = new RunResultAccumulator();
    acc.feed({
      type: "tool_execution_end",
      tool: "github",
      isError: true,
      error: { status: 403, message: "forbidden" },
    });
    expect(acc.toolError()?.message).toContain("forbidden");
  });

  it("keeps the last error when several tools fail", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", tool: "read", isError: true, error: "first" });
    acc.feed({ type: "tool_execution_end", tool: "bash", isError: true, error: "second" });
    expect(acc.toolError()).toEqual({ tool: "bash", message: "second" });
  });

  it("returns undefined when no tool errored", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", tool: "read", isError: false, result: "ok" });
    expect(acc.toolError()).toBeUndefined();
  });

  it("clears lastToolError after a later successful tool", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", tool: "bash", isError: true, error: "exit 1" });
    acc.feed({ type: "tool_execution_end", tool: "read", isError: false, result: "ok" });
    // A later success means the run did NOT end on a failing tool
    expect(acc.toolError()).toBeUndefined();
  });

  it("keeps the error when the LAST tool failed (even after an earlier success)", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", tool: "read", isError: false, result: "ok" });
    acc.feed({ type: "tool_execution_end", tool: "bash", isError: true, error: "quota exceeded" });
    expect(acc.toolError()).toEqual({ tool: "bash", message: "quota exceeded" });
  });
});

describe("mapStopReason — lastToolErrored semantics", () => {
  const baseResult = {
    exitCode: 0 as const,
    ok: true,
    agentEnded: true,
    toolErrors: false,
    maxStepsReached: false,
    finalText: "",
    messages: [],
    records: [],
    warnings: [],
  };

  it("returns error_tool when lastToolErrored is true and finalText is empty", () => {
    expect(mapStopReason({ ...baseResult, lastToolErrored: true, toolErrors: true, finalText: "" })).toBe("error_tool");
  });

  it("returns unknown (not error_tool) when lastToolErrored is false even if toolErrors sticky flag is true", () => {
    // Recovered tool failure: some earlier tool errored but the last one succeeded,
    // and the run ended with an empty completion (no agentEnded). Must be soft/retryable.
    expect(
      mapStopReason({ ...baseResult, agentEnded: false, lastToolErrored: false, toolErrors: true, finalText: "" }),
    ).toBe("unknown");
  });

  it("returns success when finalText is non-empty regardless of toolErrors", () => {
    expect(mapStopReason({ ...baseResult, lastToolErrored: true, toolErrors: true, finalText: "answer" })).toBe("success");
  });

  it("returns unknown when lastToolErrored is undefined and finalText is empty", () => {
    // Producers that predate lastToolErrored (or a run with no tools) should map to unknown
    expect(
      mapStopReason({ ...baseResult, agentEnded: false, lastToolErrored: undefined, toolErrors: false, finalText: "" }),
    ).toBe("unknown");
  });
});

describe("detectAccountError", () => {
  it("does NOT flag a successful run whose report mentions auth/rate-limit terms", () => {
    // Regression: `verify` reporting that an endpoint is "Unauthorized", or a
    // curl probing a 401, must not be mistaken for a provider account error.
    expect(
      detectAccountError({
        success: true,
        finalText: "## Verify\nThe /admin endpoint returns 401 Unauthorized — no rate limit observed.",
        toolErrorText: "curl: (7) Failed to connect to 127.0.0.1 port 4173",
        fatalErrorMessage: "bash failed: Unauthorized",
      }),
    ).toBe(false);
  });

  it("flags a genuine provider account error surfaced via the agent-error channel", () => {
    expect(
      detectAccountError({
        success: false,
        agentErrorMessage: "insufficient_quota: You exceeded your current quota",
      }),
    ).toBe(true);
  });

  it("on a failed run, folds in tool/output text to label why it failed", () => {
    expect(
      detectAccountError({
        success: false,
        toolErrorText: "Error: invalid_api_key",
      }),
    ).toBe(true);
    expect(
      detectAccountError({
        success: false,
        finalText: "the provider reported your credit balance is too low",
      }),
    ).toBe(true);
  });

  it("returns false when nothing matches", () => {
    expect(detectAccountError({ success: true, finalText: "all good" })).toBe(false);
    expect(detectAccountError({ success: false, toolErrorText: "file not found" })).toBe(false);
  });
});

describe("RunResultAccumulator truncation detection", () => {
  it("flags a run whose final assistant turn ended on a tool call", () => {
    // The prod failure mode: "I have enough. Let me confirm X" + a tool call,
    // the tool result comes back, and the loop ends before synthesis.
    const acc = new RunResultAccumulator();
    acc.feed(assistantMessageEnd({ text: "Let me check the docs.", input: 1, output: 1, cost: 0, toolCalls: 1 }));
    acc.feed({ type: "tool_execution_end", tool: "bash", isError: false, result: "grep output" });
    acc.feed({ type: "agent_end", messages: [] });
    expect(acc.endedOnToolCall()).toBe(true);
  });

  it("does not flag a run that ended on a text-only synthesis turn", () => {
    const acc = new RunResultAccumulator();
    acc.feed(assistantMessageEnd({ text: "Looking...", input: 1, output: 1, cost: 0, toolCalls: 1 }));
    acc.feed({ type: "tool_execution_end", tool: "bash", isError: false, result: "grep output" });
    // A final assistant turn with the answer text and no further tool call.
    acc.feed(assistantMessageEnd({ text: "Here is the answer.", input: 1, output: 1, cost: 0, toolCalls: 0 }));
    acc.feed({ type: "agent_end", messages: [] });
    expect(acc.endedOnToolCall()).toBe(false);
  });

  it("reflects the latest assistant turn, not earlier tool-calling ones", () => {
    const acc = new RunResultAccumulator();
    acc.feed(assistantMessageEnd({ text: "step 1", input: 1, output: 1, cost: 0, toolCalls: 2 }));
    acc.feed(assistantMessageEnd({ text: "done", input: 1, output: 1, cost: 0, toolCalls: 0 }));
    expect(acc.endedOnToolCall()).toBe(false);
  });

  it("defaults to false before any assistant turn", () => {
    const acc = new RunResultAccumulator();
    expect(acc.endedOnToolCall()).toBe(false);
  });
});

describe("RunResultAccumulator output-cap detection", () => {
  it("reports no-answer when the final turn stopped at the cap with no text of its own", () => {
    // The prod failure (a reasoning model on a 16k per-reply cap): an early
    // turn says "I'll start by reading the plan", later tool turns, then a final
    // turn that spends the whole cap thinking and stops with "length". The
    // earlier text survives as `finalText`, so nothing else noticed.
    const acc = new RunResultAccumulator();
    acc.feed(assistantMessageEnd({ text: "I'll start by reading the plan.", input: 1, output: 1, cost: 0, toolCalls: 1 }));
    acc.feed({ type: "tool_execution_end", tool: "read", isError: false, result: "plan" });
    acc.feed(assistantMessageEnd({ input: 1, output: 16384, cost: 0, stopReason: "length" }));
    acc.feed({ type: "agent_end", messages: [] });
    expect(acc.outputCapStop()).toBe("no-answer");
    expect(acc.endedOnToolCall()).toBe(false);
  });

  it("reports partial when the capped final turn carried text of its own", () => {
    const acc = new RunResultAccumulator();
    acc.feed(assistantMessageEnd({ text: "A long answer that got cut", input: 1, output: 16384, cost: 0, stopReason: "length" }));
    expect(acc.outputCapStop()).toBe("partial");
  });

  it("reflects the latest assistant turn: a capped turn followed by a finished one is none", () => {
    const acc = new RunResultAccumulator();
    acc.feed(assistantMessageEnd({ input: 1, output: 16384, cost: 0, stopReason: "length" }));
    acc.feed(assistantMessageEnd({ text: "done", input: 1, output: 1, cost: 0, stopReason: "stop" }));
    expect(acc.outputCapStop()).toBe("none");
  });

  it("defaults to none before any assistant turn", () => {
    expect(new RunResultAccumulator().outputCapStop()).toBe("none");
  });
});

describe("finalizeFromRunResult — output-cap message", () => {
  const shim = { finalize() {}, flush: () => Promise.resolve() } as unknown as Parameters<typeof finalizeFromRunResult>[2];
  const result = (finalText: string) =>
    ({ ok: true, exitCode: 0, agentEnded: true, finalText, messages: [], sessionId: "s" }) as unknown as Parameters<typeof finalizeFromRunResult>[0];

  it("fails a no-answer cap stop with the maxTokens advice", () => {
    const r = finalizeFromRunResult(result("I'll start by reading the plan."), "p", shim, Date.now(), undefined, undefined, undefined, false, "no-answer");
    expect(r.success).toBe(false);
    expect(r.stopReason).toBe("error_truncated");
    expect(r.error).toContain("output-token cap");
    expect(r.error).toContain("maxTokens");
  });

  it("names the output cap, not the step limit, when the capped turn also requested a tool", () => {
    const r = finalizeFromRunResult(result("Let me check."), "p", shim, Date.now(), undefined, undefined, undefined, true, "partial");
    expect(r.stopReason).toBe("error_truncated");
    expect(r.error).toContain("output-token cap");
    expect(r.error).not.toContain("step limit");
  });

  it("leaves a capped final answer that carried its own text a success, as before", () => {
    const r = finalizeFromRunResult(result("A long answer that got cut"), "p", shim, Date.now(), undefined, undefined, undefined, false, "partial");
    expect(r.success).toBe(true);
  });
});

describe("mustSucceed — a required tool's last call (#634)", () => {
  const shim = { finalize() {}, flush: () => Promise.resolve() } as unknown as Parameters<typeof finalizeFromRunResult>[2];
  const result = (finalText: string) =>
    ({ ok: true, exitCode: 0, agentEnded: true, finalText, messages: [], sessionId: "s" }) as unknown as Parameters<typeof finalizeFromRunResult>[0];
  const forbidden = "Resource not accessible by integration (403)";
  const publish = (acc: RunResultAccumulator, isError: boolean) =>
    acc.feed({ type: "tool_execution_end", toolName: "github_publish", isError, result: isError ? forbidden : { published: true } });

  it("names a required tool whose last call errored", () => {
    const acc = new RunResultAccumulator();
    publish(acc, true);
    acc.feed({ type: "tool_execution_end", toolName: "bash", isError: false, result: "ok" });
    expect(acc.requiredToolFailure(["github_publish"])).toEqual({ tool: "github_publish", message: forbidden });
  });

  it("clears a failure the agent retried successfully, and never counts a tool not called or not required", () => {
    const acc = new RunResultAccumulator();
    publish(acc, true);
    publish(acc, false);
    expect(acc.requiredToolFailure(["github_publish"])).toBeUndefined();
    const other = new RunResultAccumulator();
    other.feed({ type: "tool_execution_end", toolName: "bash", isError: true, result: "exit 1" });
    expect(other.requiredToolFailure(["github_publish"])).toBeUndefined();
    publish(other, true);
    expect(other.requiredToolFailure(undefined)).toBeUndefined();
    expect(other.requiredToolFailure([])).toBeUndefined();
  });

  it("reads a GitHub tool's failure from its ordinary result (agentic-pi's safeRun shape), as #634's 403 came back", () => {
    const text = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], details: {} });
    const acc = new RunResultAccumulator();
    acc.feed({
      type: "tool_execution_end",
      toolName: "github_publish",
      isError: false,
      result: text({ error: "Resource not accessible by integration", status: 403, transient: false, hint: null }),
    });
    expect(acc.requiredToolFailure(["github_publish"])).toEqual({
      tool: "github_publish",
      message: "Resource not accessible by integration (HTTP 403)",
    });
    acc.feed({ type: "tool_execution_end", toolName: "github_publish", isError: false, result: text({ published: true, sha: "abc" }) });
    expect(acc.requiredToolFailure(["github_publish"])).toBeUndefined();
    // "Nothing to publish" is a result, not a failure.
    acc.feed({ type: "tool_execution_end", toolName: "github_publish", isError: false, result: text({ published: false, reason: "nothing to publish" }) });
    expect(acc.requiredToolFailure(["github_publish"])).toBeUndefined();
    expect(reportedToolError({ content: [{ type: "text", text: "plain output with error: in it" }] })).toBeUndefined();
    expect(reportedToolError("not a result")).toBeUndefined();
  });

  it("reads the same error from a result already flattened to a string (the Claude Code transcript's form)", () => {
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", toolName: "github_publish", isError: false, result: JSON.stringify({ error: "Forbidden", status: 403 }) });
    expect(acc.requiredToolFailure(["github_publish"])).toEqual({ tool: "github_publish", message: "Forbidden (HTTP 403)" });
  });

  it("counts a call nested in a codemode script: it's the only way a tool is reached in codemode's `only` mode", () => {
    const text = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
    const acc = new RunResultAccumulator();
    acc.feed({ type: "tool_execution_end", toolCallId: "n1", parentToolCallId: "s1", toolName: "github_publish", isError: false, result: text({ error: "Forbidden", status: 403 }) });
    // The script caught it and finished cleanly: the publish still didn't land.
    acc.feed({ type: "tool_execution_end", toolCallId: "s1", toolName: "codemode", isError: false, result: text({ ok: true }) });
    expect(acc.requiredToolFailure(["github_publish"])?.message).toBe("Forbidden (HTTP 403)");
    // A retry inside the script that succeeds clears it.
    acc.feed({ type: "tool_execution_end", toolCallId: "n2", parentToolCallId: "s2", toolName: "github_publish", isError: false, result: text({ published: true }) });
    expect(acc.requiredToolFailure(["github_publish"])).toBeUndefined();
  });

  it("fails a turn that otherwise succeeded, with the tool and its error", () => {
    const answer = "Plan written, but I couldn't publish the .lastlight/ files (403).";
    const r = finalizeFromRunResult(result(answer), "p", shim, Date.now(), undefined, undefined, undefined, false, "none", {
      tool: "github_publish",
      message: forbidden,
    });
    expect(r.success).toBe(false);
    expect(r.stopReason).toBe("error_required_tool");
    expect(r.error).toBe(`Tool \`github_publish\` failed, and wasn't retried successfully: ${forbidden}`);
    expect(r.output).toBe(answer);
  });

  it("leaves a turn that failed for another reason with its own failure", () => {
    const r = finalizeFromRunResult(result("Let me check."), "p", shim, Date.now(), undefined, undefined, undefined, true, "none", {
      tool: "github_publish",
      message: forbidden,
    });
    expect(r.stopReason).toBe("error_truncated");
  });
});

describe("reclassifySuccess — degenerate 'success' guard", () => {
  const base = { hasAgentError: false, endedOnToolCall: false, finalText: "here is the answer" };

  it("keeps a real answer as success", () => {
    expect(reclassifySuccess("success", base)).toBe("success");
  });

  it("reclassifies an empty completion (agent_end, no answer, not mid-tool-call) as unknown", () => {
    // The prod failure: after burying itself in giant tool output, the final
    // turn comes back empty. mapStopReason called it "success" on agent_end
    // alone — this must fail instead of passing green.
    expect(reclassifySuccess("success", { ...base, finalText: "" })).toBe("unknown");
    expect(reclassifySuccess("success", { ...base, finalText: "   \n" })).toBe("unknown");
  });

  it("reclassifies a run cut off mid-tool-call as error_truncated (takes precedence over empty)", () => {
    expect(reclassifySuccess("success", { ...base, endedOnToolCall: true, finalText: "" })).toBe("error_truncated");
    expect(reclassifySuccess("success", { ...base, endedOnToolCall: true })).toBe("error_truncated");
  });

  it("reclassifies a run whose last turn hit the output cap as error_truncated, even with earlier text", () => {
    expect(reclassifySuccess("success", { ...base, endedOnOutputCap: true })).toBe("error_truncated");
    expect(reclassifySuccess("success", { ...base, endedOnOutputCap: true, finalText: "" })).toBe("error_truncated");
  });

  it("passes through a real agent error untouched", () => {
    expect(reclassifySuccess("error_agent", { ...base, hasAgentError: true, finalText: "" })).toBe("error_agent");
  });

  it("passes through an already-non-success reason untouched", () => {
    expect(reclassifySuccess("error_fatal", { ...base, finalText: "" })).toBe("error_fatal");
    expect(reclassifySuccess("unknown", { ...base, finalText: "" })).toBe("unknown");
  });
});

describe("stageSkillBundle", () => {
  function makeSkillSource(root: string, name: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `# ${name}\n`);
    return dir;
  }

  it("stages skills into a per-phase bundle under .lastlight-skills/<phaseKey>/", () => {
    const tmp = mkdtempSync(join(tmpdir(), "skillbundle-"));
    try {
      const src = makeSkillSource(join(tmp, "sources"), "pr-review");
      const ws = join(tmp, "workspace");
      mkdirSync(ws, { recursive: true });

      const staged = stageSkillBundle(ws, "reviewer", [src]);

      const bundle = join(ws, ".lastlight-skills", "reviewer", "pr-review");
      expect(staged).toEqual([bundle]);
      expect(existsSync(join(bundle, "SKILL.md"))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("clears only its own phase subtree, leaving sibling phases intact", () => {
    const tmp = mkdtempSync(join(tmpdir(), "skillbundle-"));
    try {
      const src = makeSkillSource(join(tmp, "sources"), "guardrails");
      const ws = join(tmp, "workspace");
      mkdirSync(ws, { recursive: true });

      stageSkillBundle(ws, "architect", [src]);
      stageSkillBundle(ws, "executor", [src]);
      // Re-staging architect must not disturb executor's bundle — the
      // isolation that makes parallel phases in one workspace safe.
      stageSkillBundle(ws, "architect", [src]);

      const skillsRoot = join(ws, ".lastlight-skills");
      expect(readdirSync(skillsRoot).sort()).toEqual(["architect", "executor"]);
      expect(existsSync(join(skillsRoot, "executor", "guardrails", "SKILL.md"))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns undefined and clears the bundle when the phase has no skills", () => {
    const tmp = mkdtempSync(join(tmpdir(), "skillbundle-"));
    try {
      const src = makeSkillSource(join(tmp, "sources"), "issue-triage");
      const ws = join(tmp, "workspace");
      mkdirSync(ws, { recursive: true });

      stageSkillBundle(ws, "triage", [src]);
      const cleared = stageSkillBundle(ws, "triage", []);

      expect(cleared).toBeUndefined();
      expect(existsSync(join(ws, ".lastlight-skills", "triage"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("the notes a turn wrote (#655)", () => {
  const settle = () => new Promise((r) => setTimeout(r, 15));

  it("counts a file rewritten with identical text, and not one left untouched", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "notes-"));
    try {
      const dir = join(tmp, "api", ".lastlight", "issue-7");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "reviewer-verdict.md"), "VERDICT: REQUEST_CHANGES\nsame findings\n");
      writeFileSync(join(dir, "architect-plan.md"), "plan\n");
      const notes = turnNotesDir({ notesDir: ".lastlight/issue-7" } as ExecutorConfig, join(tmp, "api"));
      expect(notes).toBe(dir);
      const before = snapshotNotes(notes);
      await settle();
      // The reviewer writes the very same verdict again.
      writeFileSync(join(dir, "reviewer-verdict.md"), "VERDICT: REQUEST_CHANGES\nsame findings\n");
      writeFileSync(join(dir, "status.md"), "new\n");
      expect(notesWrittenSince(notes, before).sort()).toEqual(["reviewer-verdict.md", "status.md"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("finds server mode's staged dir, and refuses a symlinked or missing one", () => {
    const tmp = mkdtempSync(join(tmpdir(), "notes-"));
    try {
      const server = {
        buildAssets: "server",
        buildAssetsDir: join(tmp, "store"),
        buildAssetsKey: { owner: "acme", repo: "api", issueKey: "issue-7" },
      } as unknown as ExecutorConfig;
      expect(turnNotesDir(server, join(tmp, "ws"))).toBeUndefined();
      mkdirSync(join(tmp, "ws", ".lastlight", "issue-7"), { recursive: true });
      expect(turnNotesDir(server, join(tmp, "ws"))).toBe(join(tmp, "ws", ".lastlight", "issue-7"));
      mkdirSync(join(tmp, "elsewhere"), { recursive: true });
      mkdirSync(join(tmp, "repo2"), { recursive: true });
      symlinkSync(join(tmp, "elsewhere"), join(tmp, "repo2", ".lastlight"));
      expect(turnNotesDir({ notesDir: ".lastlight/issue-7" } as ExecutorConfig, join(tmp, "repo2"))).toBeUndefined();
      expect(notesWrittenSince(undefined, new Map())).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("excludeFromGit", () => {
  it("adds the entry to .git/info/exclude (idempotently)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gitexclude-"));
    try {
      const repo = join(tmp, "repo");
      mkdirSync(join(repo, ".git", "info"), { recursive: true });

      excludeFromGit(repo, ".lastlight-skills");
      excludeFromGit(repo, ".lastlight-skills"); // second call must not duplicate

      const body = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
      expect(body.match(/\/\.lastlight-skills\//g)).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing exclude content", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gitexclude-"));
    try {
      const repo = join(tmp, "repo");
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      writeFileSync(join(repo, ".git", "info", "exclude"), "# git ls-files --others\n*.tmp\n");

      excludeFromGit(repo, ".lastlight-skills");

      const body = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
      expect(body).toContain("*.tmp");
      expect(body).toContain("/.lastlight-skills/");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("is a no-op when the dir is not a git checkout (workspace root)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gitexclude-"));
    try {
      // No .git here — must not throw and must not create anything.
      expect(() => excludeFromGit(tmp, ".lastlight-skills")).not.toThrow();
      expect(existsSync(join(tmp, ".git"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes the DIRECTORY form — every remaining caller registers a dir", () => {
    // The `kind: "file"` form existed for the push gate and the PR journal.
    // Both now live under `.git/`, which git never walks, so neither needs
    // excluding and no caller passes a file (see `src/engine/fix-scratch.ts`).
    const tmp = mkdtempSync(join(tmpdir(), "gitexclude-"));
    try {
      const repo = join(tmp, "repo");
      mkdirSync(join(repo, ".git", "info"), { recursive: true });

      excludeFromGit(repo, ".lastlight-skills");

      const body = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
      expect(body).toContain("/.lastlight-skills/\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

/**
 * The push gate must be rewritten every attempt (09-state-machine.md §S1): the
 * fix family shares ONE workspace per PR, so a script written by a superseded
 * diagnosis — possibly by the other fix workflow — outlives the run that wrote
 * it, and a stale gate passes green against the wrong commands.
 *
 * Staleness is now the reset's ONLY job. The gate lives under `.git/`, so
 * nothing has to be registered anywhere for it to stay out of the PR — and
 * nothing else can clear it either, since `git clean -fdx` does not enter
 * `.git/` (see `src/engine/fix-scratch.ts`, and
 * `tests/sandbox/scratch-not-committable.test.ts` for the git round-trip).
 */
describe("resetVerifyScript", () => {
  function checkout(): { tmp: string; repo: string } {
    const tmp = mkdtempSync(join(tmpdir(), "verifygate-"));
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    return { tmp, repo };
  }

  it("deletes a stale gate script", () => {
    const { tmp, repo } = checkout();
    try {
      writeFileSync(join(repo, VERIFY_SCRIPT_NAME), "#!/bin/sh\nexit 0\n");

      resetVerifyScript(repo);

      expect(existsSync(join(repo, VERIFY_SCRIPT_NAME))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("is idempotent, and touches nothing but the gate", () => {
    const { tmp, repo } = checkout();
    try {
      resetVerifyScript(repo);
      resetVerifyScript(repo);

      expect(existsSync(join(repo, VERIFY_SCRIPT_NAME))).toBe(false);
      // No exclude line is written any more — placement is the guarantee.
      expect(existsSync(join(repo, ".git", "info", "exclude"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not throw when the dir is not a checkout", () => {
    const tmp = mkdtempSync(join(tmpdir(), "verifygate-"));
    try {
      expect(() => resetVerifyScript(tmp)).not.toThrow();
      expect(existsSync(join(tmp, ".git"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
