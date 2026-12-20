/**
 * Release workflows build and publish from a TAG, named in full.
 *
 * `actions/checkout` given a short name (`v1.2.3`) resolves a branch of that
 * name before a tag, so every checkout in a release workflow takes a ref the
 * workflow resolved itself: `refs/tags/<tag>` held to the release-tag shape, or
 * a commit SHA. The resolving step is run here for real, in bash.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const WORKFLOWS = join(import.meta.dirname, "..", "..", "..", "..", ".github", "workflows");

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  uses?: string;
  environment?: string;
  permissions?: Record<string, string>;
  with?: Record<string, unknown>;
  needs?: string | string[];
  steps?: Step[];
}

function load(file: string): { jobs: Record<string, Job> } {
  return parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { jobs: Record<string, Job> };
}

function checkouts(file: string): Array<{ job: string; ref: unknown }> {
  const out: Array<{ job: string; ref: unknown }> = [];
  for (const [name, job] of Object.entries(load(file).jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/checkout@")) out.push({ job: name, ref: step.with?.ref });
    }
  }
  return out;
}

function stepRun(file: string, job: string, id: string): string {
  const step = load(file).jobs[job]?.steps?.find((s) => s.id === id);
  if (!step?.run) throw new Error(`${file}: no step ${job}.${id}`);
  return step.run;
}

/** Run a workflow step's script in bash and read back what it wrote to GITHUB_OUTPUT. */
function runStep(script: string, env: Record<string, string>): { code: number; out: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "ll-release-ref-"));
  try {
    const output = join(dir, "out");
    writeFileSync(output, "");
    let code = 0;
    try {
      execFileSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, "summary"), ...env },
        stdio: "pipe",
      });
    } catch (err) {
      code = (err as { status?: number }).status ?? 1;
    }
    const out: Record<string, string> = {};
    for (const line of readFileSync(output, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return { code, out };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("publish.yml", () => {
  const RESOLVED = "${{ needs.resolve.outputs.ref }}";

  it("checks out only the ref its resolve job produced, in every job and in the reused CI gate", () => {
    const refs = checkouts("publish.yml");
    expect(refs.length).toBeGreaterThan(0);
    for (const { job, ref } of refs) expect(ref, job).toBe(RESOLVED);
    const jobs = load("publish.yml").jobs;
    expect(jobs.checks.with?.ref).toBe(RESOLVED);
    for (const name of ["checks", "images", "npm-pack", "npm"]) {
      expect([jobs[name].needs].flat(), name).toContain("resolve");
    }
    expect(refs.map((r) => r.job)).toContain("npm-pack");
  });

  const script = () => stepRun("publish.yml", "resolve", "ref");
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  it("names a release tag in full", () => {
    const { code, out } = runStep(script(), { EVENT: "release", RELEASE_TAG: "v0.31.0", INPUT_TAG: "", REF_NAME: "v0.31.0", SHA });
    expect(code).toBe(0);
    expect(out.ref).toBe("refs/tags/v0.31.0");
    expect(out.tag).toBe("v0.31.0");
    expect(runStep(script(), { EVENT: "release", RELEASE_TAG: "v1.2.3-rc.1", INPUT_TAG: "", REF_NAME: "", SHA }).out.ref).toBe(
      "refs/tags/v1.2.3-rc.1",
    );
  });

  it("refuses a release or dispatch tag that is not release-tag shaped", () => {
    for (const bad of ["main", "v1.2", "v1.2.3 x", "refs/heads/v1.2.3", "v1.2.3\nref=main", "-v1.2.3"]) {
      expect(runStep(script(), { EVENT: "release", RELEASE_TAG: bad, INPUT_TAG: "", REF_NAME: "", SHA }).code, bad).not.toBe(0);
      expect(runStep(script(), { EVENT: "workflow_dispatch", RELEASE_TAG: "", INPUT_TAG: bad, REF_NAME: "main", SHA }).code, bad).not.toBe(0);
    }
  });

  it("takes a dispatch tag as a tag, a full SHA as a commit, and no input as the dispatched commit", () => {
    const tag = runStep(script(), { EVENT: "workflow_dispatch", RELEASE_TAG: "", INPUT_TAG: "v0.11.0", REF_NAME: "main", SHA });
    expect(tag.out).toMatchObject({ ref: "refs/tags/v0.11.0", tag: "v0.11.0" });
    const commit = runStep(script(), { EVENT: "workflow_dispatch", RELEASE_TAG: "", INPUT_TAG: SHA, REF_NAME: "main", SHA: "f".repeat(40) });
    expect(commit.out).toMatchObject({ ref: SHA, tag: SHA });
    const branch = runStep(script(), { EVENT: "workflow_dispatch", RELEASE_TAG: "", INPUT_TAG: "", REF_NAME: "feat/x", SHA });
    expect(branch.out).toMatchObject({ ref: SHA, tag: "feat-x-0123456" });
  });
});

describe.each([
  ["agentic-pi-npm.yml", "pack", "agentic-pi-v1.2.3"],
  ["agentic-pi-npm.yml", "npm", "agentic-pi-v1.2.3"],
  ["agentic-pi-image.yml", "build", "image-v1.2.3"],
  ["agentic-pi-image.yml", "release", "image-v1.2.3"],
])("%s (%s job)", (file, job, good) => {
  it("checks out a tag by its full name", () => {
    for (const { ref } of checkouts(file)) expect(ref).toBe("refs/tags/${{ steps.tag.outputs.tag }}");
  });

  it("holds the tag to the stream's release-tag shape", () => {
    const script = stepRun(file, job, "tag");
    expect(runStep(script, { TAG: good }).out.tag).toBe(good);
    for (const bad of ["main", "v1.2.3", `${good}\ntag=main`, `x${good}`]) {
      expect(runStep(script, { TAG: bad }).code, bad).not.toBe(0);
    }
  });
});

/**
 * Only the publish job holds the npm OIDC credential, and it runs no workspace
 * or dependency code: the build and pack happen in a job without it, installed
 * with lifecycle scripts off, and hand over the tarballs as an artifact.
 */
describe.each([
  ["publish.yml", "npm-pack", "npm"],
  ["agentic-pi-npm.yml", "pack", "npm"],
])("%s npm publish split", (file, packJob, publishJob) => {
  const jobs = () => load(file).jobs;

  it("gives id-token: write and the npm-release environment to the publish job alone", () => {
    for (const [name, job] of Object.entries(jobs())) {
      const isPublish = name === publishJob;
      expect(job.permissions?.["id-token"] === "write", name).toBe(isPublish);
      expect(job.environment === "npm-release", name).toBe(isPublish);
    }
    expect(jobs()[packJob].permissions).toEqual({ contents: "read" });
  });

  it("publish job checks nothing out, installs nothing and needs the pack job", () => {
    const job = jobs()[publishJob];
    expect([job.needs].flat()).toContain(packJob);
    for (const step of job.steps ?? []) {
      expect(step.uses ?? "", step.name).not.toMatch(/^actions\/checkout@|^pnpm\/action-setup@/);
      expect(step.run ?? "", step.name).not.toMatch(/pnpm (install|run|turbo|--filter)/);
    }
    expect((job.steps ?? []).some((s) => s.uses?.startsWith("actions/download-artifact@"))).toBe(true);
    expect((job.steps ?? []).some((s) => /npm publish "\$tgz" --access public --provenance/.test(s.run ?? ""))).toBe(true);
  });

  it("pack job keeps no checkout credentials and installs with --ignore-scripts", () => {
    const steps = jobs()[packJob].steps ?? [];
    const checkout = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout.length).toBe(1);
    expect(checkout[0].with?.["persist-credentials"]).toBe(false);
    const installs = steps.filter((s) => /pnpm install/.test(s.run ?? ""));
    expect(installs.length).toBeGreaterThan(0);
    for (const s of installs) expect(s.run).toMatch(/--frozen-lockfile --ignore-scripts/);
    expect(steps.some((s) => s.uses?.startsWith("actions/upload-artifact@"))).toBe(true);
  });
});
