import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { stripControl, sanitizeDeep } from "../src/terminal-safe.js";
import { terminalSafeEvent } from "../src/cli-format.js";
import { activityCommand, type ActivityOpts } from "../src/activity-cli.js";
import { renderTimeline, renderRaw, renderMessage } from "../src/cli-timeline.js";
import { mcpCommand, type McpOpts } from "../src/mcp-cli.js";

/**
 * Text the CLI didn't write — from the server, GitHub, Slack, Jira, an MCP
 * authorization server or a repository — reaches the terminal with no escape
 * sequence or control character left in it.
 */

const EVIL = "a\x1b]0;evil\x07b\x1b[2Jc\x9b31md\x1b]52;c;cGF5bG9hZA==\x07e\x1b]8;;https://x.example\x1b\\f\x00\x7f\x85\rg";
/** Nothing a terminal would act on: no ESC, no C0 but \n/\t, no DEL, no C1. */
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

describe("stripControl", () => {
  it("removes OSC, CSI (7-bit and C1), OSC 52 / OSC 8 and stray controls, keeping the text", () => {
    expect(stripControl(EVIL)).toBe("abcdefg");
  });

  it("keeps newlines, tabs and ordinary Unicode", () => {
    expect(stripControl("line 1\n\tline 2 — café ✓")).toBe("line 1\n\tline 2 — café ✓");
  });

  it("drops an unterminated sequence to the end of the text", () => {
    expect(stripControl("ok\x1b]0;no terminator")).toBe("ok");
    expect(stripControl("ok\x1b")).toBe("ok");
  });
});

describe("sanitizeDeep", () => {
  it("cleans every string, object keys included, and leaves other values alone", () => {
    const out = sanitizeDeep({ [`k\x1b[2J`]: [`v${EVIL}`, 3, null, true], n: { s: "\x9b1mx" } });
    expect(out).toEqual({ k: ["vabcdefg", 3, null, true], n: { s: "x" } });
  });
});

describe("terminalSafeEvent (every SSE event)", () => {
  it("cleans escapes a JSON payload only turns into controls once parsed", () => {
    const data = JSON.stringify({ role: "assistant", content: EVIL });
    expect(data).toContain("\\u001b"); // escaped in the wire form …
    const parsed = JSON.parse(terminalSafeEvent(data));
    expect(parsed.content).toBe("abcdefg"); // … and gone once parsed
  });

  it("cleans a plain log line", () => {
    expect(terminalSafeEvent(`log ${EVIL}`)).toBe("log abcdefg");
  });
});

describe("printed output", () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    const keep = (...a: unknown[]) => void printed.push(a.join(" "));
    vi.spyOn(console, "log").mockImplementation(keep);
    vi.spyOn(console, "error").mockImplementation(keep);
  });
  afterEach(() => vi.restoreAllMocks());

  /** The printed text with the CLI's own SGR colouring removed. */
  const plain = () => printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

  it("activity: a display name, action and target from the server", async () => {
    const apiGet = vi.fn(async () => ({
      activity: [
        { id: "1", createdAt: new Date().toISOString(), actorLogin: "octo", actorType: "github", action: `cron.fire${EVIL}`, targetType: "cron", targetId: `x${EVIL}`, outcome: "ok" },
      ],
      total: 1,
      users: { octo: { name: `Octo${EVIL}` } },
    })) as unknown as ActivityOpts["apiGet"];
    await activityCommand([], { apiGet });
    expect(plain()).not.toMatch(UNSAFE);
    expect(plain()).toContain("Octoabcdefg");
  });

  it("timeline: prose, tool arguments and a result whose JSON text holds escaped controls", () => {
    const messages = [
      { role: "assistant", content: `said ${EVIL}`, tool_calls: [{ id: "t1", function: { name: `bash${EVIL}`, arguments: { command: `ls ${EVIL}` } } }] },
      { role: "tool", tool_call_id: "t1", content: JSON.stringify({ content: [{ type: "text", text: `out ${EVIL}` }] }) },
      { role: "user", content: [{ type: "text", text: `asked ${EVIL}` }] },
    ];
    for (const lines of [renderTimeline(messages), renderRaw(messages), renderMessage(messages[0])]) {
      const text = lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
      expect(text).not.toMatch(UNSAFE);
    }
    expect(renderRaw(messages).join("\n")).toContain("out abcdefg");
  });

  it("mcp list: a server's last error from the instance", async () => {
    const o: McpOpts = {
      apiGet: vi.fn(async () => ({
        servers: [{ name: "tracker", transport: "http", url: "https://m.example/mcp", auth: "oauth", enabled: true, signedIn: false, lastError: `boom${EVIL}` }],
      })),
      apiRequest: vi.fn(async () => ({ status: 200, data: {} })),
    };
    await mcpCommand(["list"], o);
    expect(plain()).not.toMatch(UNSAFE);
    expect(plain()).toContain("boomabcdefg");
  });
});
