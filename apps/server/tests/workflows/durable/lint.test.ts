/**
 * The durable lint rules (`scripts/lint-durable-workflows.mjs`, #435 Phase 1
 * PR 2) against fixtures: every line marked `// EXPECT <rule>` in
 * `violations.ts` is reported with that rule and nothing else is, and
 * `clean.ts` (correct code, a non-kernel look-alike, the escape hatch) is not.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const serverDir = join(__dirname, "../../..");
const fixture = "tests/workflows/durable/lint-fixture";

function lint(): { code: number; reported: string[] } {
  try {
    execFileSync(process.execPath, ["scripts/lint-durable-workflows.mjs", fixture], { cwd: serverDir, stdio: "pipe" });
    return { code: 0, reported: [] };
  } catch (err) {
    const e = err as { status: number; stderr: Buffer };
    const reported = e.stderr
      .toString()
      .split("\n")
      .map((l) => /\/(\w+\.ts):(\d+) {2}\[([\w-]+)\]/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => `${m[1]}:${m[2]} ${m[3]}`);
    return { code: e.status, reported };
  }
}

describe("lint-durable-workflows", () => {
  it("reports exactly the marked lines in violations.ts, and nothing in clean.ts", () => {
    const expected = readFileSync(join(serverDir, fixture, "violations.ts"), "utf8")
      .split("\n")
      .flatMap((line, i) => {
        const m = /\/\/ EXPECT ([\w-]+)/.exec(line);
        return m ? [`violations.ts:${i + 1} ${m[1]}`] : [];
      });
    expect(expected.length).toBeGreaterThan(0);
    const { code, reported } = lint();
    expect(code).toBe(1);
    expect(reported.sort()).toEqual(expected.sort());
  });
});
