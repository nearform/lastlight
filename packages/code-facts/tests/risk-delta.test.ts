/**
 * Issue #429's pure pieces: risk tiers (`risk.ts`) and the re-review delta's
 * identity and classification (`review-delta.ts`). The units-level behaviour
 * is in `units.test.ts`; the site and gate behaviour in `site-review.test.ts`.
 */
import { describe, expect, it } from "vitest";

import { anchorDelta, classifyDelta, contentShaOf, isTrivialLine, lineHash, lineHashesOf, numberKeys, type DeltaInput } from "../src/review-delta.js";
import { convergenceVerdict } from "../src/review-coverage.js";
import { bumpTier, globMatch, matchesGlob, MAX_RISK_GLOB_LENGTH, pathRisk, unitRisk } from "../src/risk.js";

describe("risk tiers", () => {
  it("matches globs with isGeneratedPath's semantics: a slash-less glob is a basename anywhere", () => {
    expect(matchesGlob("packages/x/README.md", "*.md")).toBe(true);
    expect(matchesGlob("src/db/migrations/001.ts", "**/migrations/**")).toBe(true);
    expect(matchesGlob("migrations/001.ts", "**/migrations/**")).toBe(true);
    expect(matchesGlob("src/a/b.ts", "src/*.ts")).toBe(false);
  });

  /**
   * The same cases core's `globMatch` (`apps/server/src/engine/generated-paths.ts`)
   * is held to, on full paths; `matchesGlob` adds only the slash-less basename rule.
   */
  it.each([
    ["*a*a*b", "xaxaxb", true],
    ["gen/*.pb.go", "a/b/c.pb.go", false],
    ["gen/*.pb.go", "gen/c.pb.go", true],
    ["gen/*.pb.go", "gen/deep/c.pb.go", false],
    ["gen/**", "gen/deep/c.pb.go", true],
    ["**/yarn.lock", "packages/a/yarn.lock", true],
    ["**/*.pb.go", "deep/a/b/c.pb.go", true],
    ["**/__generated__/**", "__generated__/a.ts", true],
    ["**/__generated__/**", "src/__generated__/a.ts", true],
    ["go.sum", "goxsum", false],
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
  ])("glob %s against %s → %s", (glob, path, expected) => {
    expect(globMatch(glob, path)).toBe(expected);
  });

  it("matches a pathological pattern without backtracking, and refuses an over-long one", () => {
    const evil = "**a**a**a**a**a**a**a**a**a**a**a**a**b";
    expect(matchesGlob("a".repeat(4000), evil)).toBe(false);
    expect(matchesGlob(`src/${"a".repeat(4000)}`, `src/${evil}`)).toBe(false);
    expect(matchesGlob("x", "*".repeat(MAX_RISK_GLOB_LENGTH + 1))).toBe(false);
    expect(matchesGlob("x", "*".repeat(MAX_RISK_GLOB_LENGTH))).toBe(true);
  });

  it("takes the first configured rule, then test paths, then the defaults, then medium", () => {
    expect(pathRisk("docs/guide.md").tier).toBe("low");
    expect(pathRisk("src/db/migrations/001.sql").tier).toBe("high");
    expect(pathRisk("src/auth/login.test.ts")).toEqual({ tier: "low", why: "test path" });
    expect(pathRisk("src/service.ts")).toEqual({ tier: "medium", why: "default" });
    // A configured rule beats both a default and the test-path rule.
    const rules = [{ glob: "**/auth/**", tier: "critical" as const }, { glob: "*.md", tier: "medium" as const }];
    expect(pathRisk("src/auth/login.test.ts", rules).tier).toBe("critical");
    expect(pathRisk("docs/guide.md", rules).tier).toBe("medium");
  });

  it("raises a unit at most one tier, and never past critical", () => {
    expect(unitRisk("src/a.ts", { families: ["security", "state"], fanIn: 99 }).tier).toBe("high");
    expect(unitRisk("src/a.ts", { families: [], fanIn: 4 }).tier).toBe("medium");
    expect(unitRisk("src/a.ts", { families: [], fanIn: 5 }).why).toMatch(/fan-in 5/);
    expect(bumpTier("critical")).toBe("critical");
  });
});

describe("the re-review delta", () => {
  const lines = ["// header", "function f() {", "  return 1;", "}"];

  it("hashes a unit's own lines, not their numbers or trailing whitespace", () => {
    const shifted = ["// header", "// a new comment above", "function f() {", "  return 1;   ", "}"];
    expect(contentShaOf(shifted, [[3, 5]])).toBe(contentShaOf(lines, [[2, 4]]));
    expect(contentShaOf(lines, [[2, 3]])).not.toBe(contentShaOf(lines, [[2, 4]]));
  });

  it("hashes a line to 22 base64url characters, free of its number and indent but bound to its path and neighbours", () => {
    const file = ["const total = sum(xs);", "", "return total * rate;"];
    expect(lineHash("a.ts", file, 1)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Moved down a line, re-indented: the same line.
    const shifted = ["", "    const total = sum(xs);  ", "return total * rate;"];
    expect(lineHash("a.ts", shifted, 2)).toBe(lineHash("a.ts", file, 1));
    // The same text in another file, or among other code, is a different line.
    expect(lineHash("b.ts", file, 1)).not.toBe(lineHash("a.ts", file, 1));
    expect(lineHash("a.ts", ["const total = sum(xs);", "return total * evil;"], 1)).not.toBe(lineHash("a.ts", file, 1));
  });

  it("numbers colliding keys in order, and leaves unique keys alone", () => {
    expect(numberKeys(["a::f", "a::g", "a::f", "a::f"])).toEqual(["a::f", "a::g", "a::f#2", "a::f#3"]);
  });

  const unit = (key: string, contentSha: string | null, file: string, cores: [number, number][], neighbourSites: string[] = []): DeltaInput => ({
    key,
    contentSha,
    file,
    cores,
    neighbourSites,
  });

  it("classifies new, changed, affected (either direction) and unchanged", () => {
    const prior = {
      version: 1 as const,
      head: null,
      units: [
        { key: "a.ts::fixed", contentSha: "old" },
        { key: "a.ts::caller", contentSha: "s1" },
        { key: "b.ts::callee", contentSha: "s2" },
        { key: "c.ts::far", contentSha: "s3" },
        { key: "(pr)", contentSha: null },
      ],
    };
    const deltas = classifyDelta(
      [
        unit("a.ts::fixed", "new-sha", "a.ts", [[10, 20]]),
        unit("a.ts::added", "x", "a.ts", [[40, 45]]),
        // Calls into the fixed function (its callee is declared at a.ts:12).
        unit("a.ts::caller", "s1", "a.ts", [[30, 35]], ["a.ts:12"]),
        // Called FROM the new function.
        unit("b.ts::callee", "s2", "b.ts", [[1, 5]], ["a.ts:42"]),
        unit("c.ts::far", "s3", "c.ts", [[1, 9]], ["d.ts:3"]),
        unit("(pr)", null, "", []),
      ],
      prior,
    );
    expect(deltas).toEqual(["changed", "new", "affected", "affected", "unchanged", "changed"]);
  });
});

describe("the anchor delta — is a finding's code new since the last review?", () => {
  /** A prior review that covered every line of each file. */
  const prior = (files: Record<string, string[]>, format: 2 | null = 2) => ({
    version: 1 as const,
    head: null,
    units: [],
    files: Object.fromEntries(Object.entries(files).map(([p, lines]) => [p, lineHashesOf(p, lines, [[1, lines.length]])])),
    ...(format ? { lineHashFormat: format } : {}),
  });
  const at = (lines: string[], from: number, to = from) => ({ lines, from, to });
  const before = ["const total = sum(xs);", "return total * rate;"];

  it("is null on a first review — nothing is gated", () => {
    expect(anchorDelta(null, "a.ts", at(before, 1), "unchanged")).toBeNull();
  });

  it("is unchanged when every non-trivial anchored line was already there, with the same neighbours", () => {
    const head = ["", "const total = sum(xs);", "", "  return total * rate;", "}"];
    expect(anchorDelta(prior({ "a.ts": before }), "a.ts", at(head, 2, 5), "changed")).toBe("unchanged");
  });

  it("is new when any anchored line is new, or the file was never recorded, or cannot be read", () => {
    const p = prior({ "a.ts": before });
    expect(anchorDelta(p, "a.ts", at(["const total = sum(xs);", "return total * newRate;"], 1, 2), "unchanged")).toBe("new");
    expect(anchorDelta(p, "b.ts", at(before, 1), "unchanged")).toBe("new");
    expect(anchorDelta(p, "a.ts", { lines: null, from: 1, to: 1 }, "unchanged")).toBe("new");
  });

  it("calls a copied line new when it sits among different code", () => {
    // The reviewed line, pasted verbatim above a new line: its text is old, its context is not.
    const head = [...before, "const total = sum(xs);", "deleteEverything(total);"];
    expect(anchorDelta(prior({ "a.ts": before }), "a.ts", at(head, 3), "unchanged")).toBe("new");
  });

  it("never matches hashes written by an older format", () => {
    // Same lines, same prior — but without the format marker the recorded hashes are not read.
    expect(anchorDelta(prior({ "a.ts": before }, null), "a.ts", at(before, 1, 2), "unchanged")).toBe("new");
    // An old 6-character, context-free hash string is ignored too.
    const legacy = { version: 1 as const, head: null, units: [], files: { "a.ts": "AbCdEfGhIjKl" } };
    expect(anchorDelta(legacy, "a.ts", at(before, 1), "unchanged")).toBe("new");
  });

  it("falls back to the unit's delta when the anchor holds no line worth hashing", () => {
    const p = prior({ "a.ts": before });
    expect(anchorDelta(p, "a.ts", at(["}", ");"], 1, 2), "unchanged")).toBe("unchanged");
    expect(anchorDelta(p, "a.ts", at(["}"], 1), "affected")).toBe("new");
    expect(isTrivialLine("  });  ")).toBe(true);
    expect(isTrivialLine("x = 1")).toBe(true);
    expect(isTrivialLine("total = 1")).toBe(false);
  });
});
