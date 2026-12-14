/**
 * The AWS SDK must not be reachable from src/ — not as a static import, and not
 * as a literal `import("@aws-sdk/…")` or type reference either.
 *
 * Two reasons, the same shape as `tests/state/driver-isolation.test.ts`:
 * a local-fs deployment must never LOAD the SDK, and the SDK's type
 * declarations must never enter the program. `@aws-sdk/types` and
 * `@smithy/types` declare empty global `ReadableStream` / `Blob` /
 * `RequestInit` interfaces, and with them in the program callback parameters
 * across core turned implicitly `any` (8 errors in files that have nothing to
 * do with S3). `s3-blob-store.ts` therefore imports through a non-literal
 * specifier and describes the calls it makes structurally. Any literal
 * mention of the package in a specifier position undoes that.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

/** `from "@aws-sdk/…"`, `import("@aws-sdk/…")`, `import "@aws-sdk/…"` — any literal specifier. */
const SDK_SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](@aws-sdk\/[^"']+|@smithy\/[^"']+)["']/g;

describe("AWS SDK isolation", () => {
  it("no module under src/ names an @aws-sdk or @smithy package as a module specifier", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      for (const m of readFileSync(file, "utf8").matchAll(SDK_SPECIFIER_RE)) {
        offenders.push(`${file.slice(SRC.length + 1)} → ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
