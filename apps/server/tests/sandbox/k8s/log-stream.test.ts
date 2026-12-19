import { describe, it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";
import { streamPodLog } from "#src/sandbox/k8s/log-stream.js";
import { createLineSplitter, TRUNCATED_LINE_MARKER } from "#src/sandbox/line-splitter.js";

describe("streamPodLog", () => {
  it("forwards complete lines and resolves on stream end", async () => {
    const fakeLog = {
      log: vi.fn(async (_ns, _pod, _c, stream: PassThrough) => {
        stream.write('{"type":"a"}\n{"type":"b"}\n');
        stream.end();
        return { abort() {} };
      }),
    } as any;
    const lines: string[] = [];
    await streamPodLog(fakeLog, "ns", "p", "agent", (l) => lines.push(l));
    expect(lines).toEqual(['{"type":"a"}', '{"type":"b"}']);
  });
});

describe("streamPodLog line cap", () => {
  it("truncates an over-long line, drops its rest, and keeps the lines after it", async () => {
    const fakeLog = {
      log: vi.fn(async (_ns, _pod, _c, stream: PassThrough) => {
        // An unterminated run far past the cap, fed in many chunks, then a normal line.
        for (let i = 0; i < 40; i++) stream.write("x".repeat(1000));
        stream.write("tail-of-long\n{\"type\":\"after\"}\n");
        stream.end();
        return { abort() {} };
      }),
    } as any;
    const lines: string[] = [];
    await streamPodLog(fakeLog, "ns", "p", "agent", (l) => lines.push(l), { maxLineChars: 4096 });
    expect(lines).toHaveLength(2);
    expect(lines[0]!.startsWith("x".repeat(4096))).toBe(true);
    expect(lines[0]!.endsWith(TRUNCATED_LINE_MARKER)).toBe(true);
    expect(lines[0]!.length).toBe(4096 + TRUNCATED_LINE_MARKER.length);
    expect(lines[1]).toBe('{"type":"after"}');
  });

  it("truncates an over-long line that arrives whole in one chunk", () => {
    const lines: string[] = [];
    const split = createLineSplitter((l) => lines.push(l), { maxLineChars: 8 });
    split.push("0123456789abc\nok\npartial");
    split.flush();
    expect(lines).toEqual([`01234567${TRUNCATED_LINE_MARKER}`, "ok", "partial"]);
  });
});
