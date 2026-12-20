/**
 * The agentic-pi VM image build runs third-party package code (the gondolin CLI
 * and its dependency tree), so it holds a read-only token, keeps no checkout
 * credentials, and installs that tree only from the workspace lockfile with
 * lifecycle scripts off. Only the release job, which runs no package code,
 * holds `contents: write`.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const FILE = join(
  import.meta.dirname, "..", "..", "..", "..", ".github", "workflows", "agentic-pi-image.yml",
);

interface Step { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }
interface Job { permissions?: Record<string, string> | string; steps?: Step[] }
interface Workflow { permissions?: Record<string, string> | string; jobs: Record<string, Job> }

const wf = parse(readFileSync(FILE, "utf8")) as Workflow;

function effectivePermissions(job: Job): Record<string, string> | string | undefined {
  return job.permissions ?? wf.permissions;
}

describe("agentic-pi-image.yml", () => {
  it("grants contents: write to the release job only", () => {
    expect(wf.permissions === undefined || JSON.stringify(wf.permissions) === JSON.stringify({ contents: "read" }))
      .toBe(true);
    expect(effectivePermissions(wf.jobs.build!)).toEqual({ contents: "read" });
    expect(effectivePermissions(wf.jobs.release!)).toEqual({ contents: "write" });
  });

  it("keeps no credentials from the build job's checkout", () => {
    const checkouts = (wf.jobs.build!.steps ?? []).filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const c of checkouts) expect(c.with?.["persist-credentials"]).toBe(false);
  });

  it("installs packages only from the lockfile, with lifecycle scripts off", () => {
    const runs = (wf.jobs.build!.steps ?? []).map((s) => s.run ?? "").filter(Boolean);
    const installs = runs.flatMap((r) =>
      r.split("\n").filter((l) => /\b(npm|pnpm|yarn|npx)\b.*\b(install|add|i)\b/.test(l) || /\bnpx\b/.test(l)),
    );
    expect(installs.length).toBeGreaterThan(0);
    for (const line of installs) {
      expect(line).toMatch(/^\s*pnpm install\b/);
      expect(line).toContain("--frozen-lockfile");
      expect(line).toContain("--ignore-scripts");
    }
  });
});
