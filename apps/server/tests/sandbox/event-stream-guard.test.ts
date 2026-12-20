import { describe, it, expect } from "vitest";
import { parseLine } from "#src/sandbox/sandbox.js";

/**
 * The agent's event stream arrives on the sandbox's stdout, which a command
 * the agent runs can also write to (same UID, `/proc/<pid>/fd/1`). The parser
 * treats it as untrusted: one session, pinned from the first record.
 */
function feed(lines: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const onLine = parseLine((r) => out.push(r));
  for (const l of lines) onLine(typeof l === "string" ? l : JSON.stringify(l));
  return out;
}

const header = { type: "session", version: 3, id: "abc123", timestamp: "t", cwd: "/w" };
const ev = (type: string, extra: Record<string, unknown> = {}) => ({ type, sessionId: "abc123", timestamp: "t", ...extra });

describe("agent event stream guard", () => {
  it("passes a well-formed stream through", () => {
    const recs = feed([header, ev("agent_start"), ev("agent_end", { messages: [] })]);
    expect(recs.map((r) => r.type)).toEqual(["session", "agent_start", "agent_end"]);
  });

  it("drops a second session header (no switching the transcript or run identity)", () => {
    const recs = feed([header, ev("agent_start"), { ...header, id: "other-run" }, ev("agent_end")]);
    expect(recs.map((r) => r.type)).toEqual(["session", "agent_start", "agent_end"]);
    expect(recs.some((r) => r.id === "other-run")).toBe(false);
  });

  it("drops records carrying another session's id, or none", () => {
    const recs = feed([
      header,
      ev("message_end", { sessionId: "zzz", message: { role: "assistant", content: [{ type: "text", text: "forged" }] } }),
      { type: "agent_end", messages: [] },
      ev("agent_end"),
    ]);
    expect(recs).toHaveLength(2);
    expect(JSON.stringify(recs)).not.toContain("forged");
  });

  it("pins from the first record when the header is missing", () => {
    const recs = feed([ev("agent_start"), ev("agent_end", { sessionId: "zzz" }), ev("agent_end")]);
    expect(recs).toHaveLength(2);
  });

  it("refuses a session id that is not a plain token", () => {
    expect(feed([{ ...header, id: "../../etc/passwd" }, ev("agent_start", { sessionId: "../../etc/passwd" })])).toEqual([]);
  });

  it("keeps a pre-session fatal_error (agentic-pi failing before it starts)", () => {
    const recs = feed([{ type: "fatal_error", error: { name: "Error", message: "bad frame" } }]);
    expect(recs.map((r) => r.type)).toEqual(["fatal_error"]);
  });

  it("drops records whose usage would lower the run's metered cost", () => {
    const recs = feed([
      header,
      ev("message_end", { message: { role: "assistant", content: [], usage: { input: -1e9, cost: { total: -50 } } } }),
      ev("usage_snapshot", { stats: { tokens: { total: -5 }, cost: Number.NaN } }),
      ev("message_end", { message: { role: "assistant", content: [], usage: { input: 10, cost: { total: 0.01 } } } }),
    ]);
    expect(recs.map((r) => r.type)).toEqual(["session", "message_end"]);
    expect((recs[1]!.message as { usage: { input: number } }).usage.input).toBe(10);
  });

  it("drops malformed records: no type, odd type, non-object, bad JSON", () => {
    const recs = feed([header, { sessionId: "abc123" }, ev("Has Spaces"), "[1,2]", "{not json", "plain text", ev("turn_end")]);
    expect(recs.map((r) => r.type)).toEqual(["session", "turn_end"]);
  });
});
