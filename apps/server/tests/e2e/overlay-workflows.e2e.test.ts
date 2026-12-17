/**
 * Overlay TypeScript workflows, end to end (#435 Phase 6, slices 3 and 6).
 * Every overlay file is written into the harness's overlay `workflows/` and
 * loaded by the real boot, exactly as `instance/workflows/*.ts` is on a host.
 *
 * 1. **An added workflow** (`license-audit`) reacts to `pr.opened` through its
 *    `on:`, beside the built-in pr-review on the same PR. It reads an option
 *    from the operator's `workflows.license-audit` block and a helper from
 *    `workflows/lib/`. Both run; the PR lock queues the second behind the
 *    first, so they never overlap. History: `overlay-added-workflow.json`.
 * 2. **A fork of pr-review** made by the CLI's own `lastlight fork pr-review`
 *    code path, with one step added. It replaces the built-in: one pr-review
 *    run, at version `1-fork.1`, with the extra step in its history.
 *    History: `overlay-fork-pr-review.json`.
 * 3. **A fork that changes its triggers**: issue-triage forked the same way,
 *    its `on:` cut down to `issue.labeled` with the label `triage-me`. An
 *    opened issue runs nothing; the label runs the fork.
 *    History: `overlay-fork-triggers.json`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { startHarness, type Harness } from "./harness.js";
import { issueLabeled, issueOpened, pullRequest } from "./payloads.js";
import { tablesOf } from "#src/state/client.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(HERE, "..", "..");
const FORK_CLI = resolve(SERVER_ROOT, "..", "..", "packages", "cli", "src", "fork-cli.ts");

const usage = (input: number, output: number) => ({ input, output });
const done = (r: { status: string }) => ["succeeded", "failed", "cancelled"].includes(r.status);

/**
 * Fork a built-in with the CLI's real `lastlight fork <name>` (`fork-cli.ts`'s
 * `fork`), into a throwaway overlay, and return the file it wrote. `--home`
 * points at a temporary checkout whose `apps/server` is this one, so the
 * source comes from core's `workflow-sources/` snapshots, as the bundled copy
 * does. The CLI is imported by path: core has no package edge to it.
 */
async function forkBuiltIn(name: string): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "lastlight-e2e-fork-"));
  try {
    mkdirSync(join(home, "apps"));
    symlinkSync(SERVER_ROOT, join(home, "apps", "server"), "dir");
    const cli = (await import(pathToFileURL(FORK_CLI).href)) as {
      fork(args: string[], opts: { home?: string }): Promise<void>;
    };
    const log = console.log;
    console.log = () => {};
    try {
      await cli.fork([name], { home });
    } finally {
      console.log = log;
    }
    return readFileSync(join(home, "instance", "workflows", `${name}.ts`), "utf8");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** `name@version` of every engine run of `workflow` (the version OpenWorkflow ran it at). */
async function engineVersions(h: Harness, workflow: string): Promise<string[]> {
  const t = tablesOf(h.db.client);
  const rows = await h.db.client.select({ name: t.owWorkflowRuns.workflowName, version: t.owWorkflowRuns.version }).from(t.owWorkflowRuns);
  return rows.filter((r) => r.name === workflow).map((r) => `${r.name}@${r.version}`);
}

/** Replace exactly one occurrence of `from` in `source`, or throw. */
function editOnce(source: string, from: string | RegExp, to: string): string {
  const hits = typeof from === "string" ? source.split(from).length - 1 : [...source.matchAll(new RegExp(from, "g"))].length;
  if (hits !== 1) throw new Error(`expected one match for ${String(from)}, found ${hits}`);
  return source.replace(from, to);
}

// ── shared PR fixture ───────────────────────────────────────────────────────

const PR = 4;
const HEAD = "feature/divide";
const TITLE = "Add a divide helper";
const PR_BODY = "Adds `divide(a, b)`.";
const MAIN_FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.0.0", license: "MIT", type: "module" }, null, 2) + "\n",
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
};
const HEAD_FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.1.0", license: "GPL-3.0", type: "module" }, null, 2) + "\n",
  "src/math.js": MAIN_FILES["src/math.js"] + "\nexport function divide(a, b) {\n  return a / b;\n}\n",
};
const PULL_FIXTURE = {
  number: PR,
  title: TITLE,
  body: PR_BODY,
  base_ref: "main",
  head_ref: HEAD,
  base_commit: "0000000",
  head_commit: "0000000",
  user: "contributor",
};

/** One review turn that writes an APPROVE with no findings. */
function approvingReview(): ScriptHandle {
  return registerScript(
    "review",
    [
      {
        toolCalls: [
          {
            name: "write",
            args: {
              path: ".lastlight/pr-review/findings.json",
              content: JSON.stringify({ skip: false, summary: "Adds divide(); nothing to raise.", event: "APPROVE", findings: [] }),
            },
          },
        ],
        usage: usage(4000, 120),
        expect: (ctx) => {
          if (!ctx.prompt.includes(`prNumber: ${PR}`)) throw new Error("review prompt lacks the PR context");
        },
      },
      { text: "Wrote .lastlight/pr-review/findings.json.", usage: usage(4100, 10) },
    ],
    { match: "Use the **pr-review** skill" },
  );
}

/** Push the PR head, point the fake at it, and deliver `pull_request.opened`. */
async function openPr(h: Harness): Promise<string> {
  const base = h.mainSha();
  const head = h.pushCommit(HEAD, HEAD_FILES, "feat: divide; relicense");
  h.setPullRef(PR, head);
  h.github.setHead(PR, head);
  h.github.setPullFiles(PR, h.diffFiles(base, head));
  const res = await h.deliverWebhook(
    "pull_request",
    pullRequest({ owner: h.owner, repo: h.repo }, "opened", { number: PR, title: TITLE, body: PR_BODY, headRef: HEAD, headSha: head, baseSha: base }),
  );
  expect(res.status).toBe(202);
  return head;
}

// ── 1. an added workflow beside the built-in pr-review ─────────────────────

const LICENSE_AUDIT = `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
import { auditManifest } from "./lib/licenses.js";

export const definition = defineWorkflow({
  name: "license-audit",
  version: "1",
  description: "Check that a pull request's package.json declares an allowed license.",
  options: z.object({ allowed: z.array(z.string()).default(["MIT"]) }),
  policy: { gitAccess: "read", workspace: "per-run", prScoped: true, prepopulatePrHeadRef: true },
  classification: {
    intent: "license-audit",
    description: "LICENSE-AUDIT — The user asks whether this pull request's license is allowed.",
    examples: ['"is this license ok?" on a PR → INTENT: LICENSE-AUDIT, REPO: NONE, ISSUE: NONE, REASON: NONE'],
  },
  on: [{ event: "pr.opened" }, { intent: "license-audit", in: ["pr"] }],
  async run(ctx) {
    const manifest = await ctx.bash("read-manifest", "cat package.json", { access: "read" });
    if (!manifest.success) return { success: false, summary: "could not read package.json" };
    const verdict = await ctx.step("audit", () => auditManifest(manifest.output, ctx.options.allowed));
    await ctx.notify("verdict", "{{message}}", { message: verdict.message });
    return { success: true, summary: verdict.message };
  },
});
`;

const LICENSE_HELPER = `
export interface LicenseVerdict {
  allowed: boolean;
  message: string;
}

/** Read package.json's \`license\` and check it against the allowed list. */
export function auditManifest(manifestText: string, allowed: readonly string[]): LicenseVerdict {
  const license = (JSON.parse(manifestText) as { license?: string }).license ?? "UNLICENSED";
  const ok = allowed.includes(license);
  return {
    allowed: ok,
    message: ok
      ? \`license-audit: \${license} is allowed.\`
      : \`license-audit: package.json declares \${license}, which is not in the allowed list (\${allowed.join(", ")}).\`,
  };
}
`;

describe("e2e: an overlay-added workflow runs beside the built-in pr-review", () => {
  let h: Harness;
  let review: ScriptHandle;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "overlay-added-workflow",
      files: MAIN_FILES,
      github: { pulls: [PULL_FIXTURE] },
      config: {
        review: { trigger: "eager" },
        workflows: { "license-audit": { allowed: ["MIT", "Apache-2.0"] } },
      },
      overlayFiles: {
        "workflows/license-audit.ts": LICENSE_AUDIT,
        "workflows/lib/licenses.ts": LICENSE_HELPER,
      },
    });
    review = approvingReview();
  }, 120_000);

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("runs both on one pr.opened, one after the other, with the operator's option", async () => {
    await openPr(h);
    const finished = await h.waitForRun(
      (runs) => {
        const mine = runs.filter((r) => ["license-audit", "pr-review"].includes(r.workflowName));
        return mine.length === 2 && mine.every(done) ? mine[0] : undefined;
      },
      { label: "license-audit and pr-review to finish", timeoutMs: 180_000 },
    );
    expect(finished).toBeDefined();
    const runs = (await h.runs()).filter((r) => ["license-audit", "pr-review"].includes(r.workflowName));
    expect(runs.map((r) => [r.workflowName, r.status]).sort()).toEqual([
      ["license-audit", "succeeded"],
      ["pr-review", "succeeded"],
    ]);
    review.assertConsumed();

    // Never two runs on the PR at once: the second was admitted only after the first finished.
    const [first, second] = [...runs].sort((a, b) => (a.admittedAt ?? "").localeCompare(b.admittedAt ?? ""));
    expect(first!.finishedAt, "the first run's finish").toBeDefined();
    expect(second!.admittedAt! >= first!.finishedAt!, `${second!.workflowName} admitted before ${first!.workflowName} finished`).toBe(true);

    // The operator's workflows.license-audit block reached the frozen options,
    // and the lib/ helper read the PR head's package.json.
    expect(h.github.commentsOn(PR)).toContain(
      "license-audit: package.json declares GPL-3.0, which is not in the allowed list (MIT, Apache-2.0).",
    );
    expect(h.github.submittedReviews(PR, { all: true }).map((r) => r.event)).toEqual(["APPROVE"]);

    const history = await h.recordHistory();
    const audit = history.runs.find((r) => r.workflow === "license-audit")!;
    expect(audit.executions.map((e) => e.skill)).toEqual(["license-audit:read-manifest"]);
  });
});

// ── 2. a fork of pr-review with an extra step ──────────────────────────────

describe("e2e: a fork of pr-review, made by `lastlight fork`, replaces the built-in", () => {
  let h: Harness;
  let review: ScriptHandle;
  let forked: string;

  beforeAll(async () => {
    const source = await forkBuiltIn("pr-review");
    // The fork as `lastlight fork` wrote it: only the version and forkedFrom changed.
    expect(source).toContain('version: "1-fork.1",');
    expect(source).toContain('forkedFrom: { workflow: "pr-review", version: "1" },');
    // The operator's edit: one step ahead of the review. (A further edit
    // would bump the version again; this is the first, so 1-fork.1 stands.)
    forked = editOnce(
      source,
      "  run: (ctx) => run(ctx),\n",
      [
        "  run: async (ctx) => {",
        "    // The fork's extra step: a house-rules check ahead of the review.",
        '    const rules = await ctx.bash("house-rules", "echo house rules checked");',
        '    if (!rules.success) return { success: false, summary: "house-rules failed" };',
        "    return run(ctx);",
        "  },",
        "",
      ].join("\n"),
    );
    h = await startHarness({
      scenario: "overlay-fork-pr-review",
      files: MAIN_FILES,
      github: { pulls: [PULL_FIXTURE] },
      config: { review: { trigger: "eager" } },
      overlayFiles: { "workflows/pr-review.ts": forked },
    });
    review = approvingReview();
  }, 120_000);

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("runs the fork, with its extra step, instead of the built-in", async () => {
    await openPr(h);
    const run = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "pr-review" && done(r)), {
      label: "the forked pr-review to finish",
      timeoutMs: 180_000,
    });
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    review.assertConsumed();
    // One pr-review run, and it is the fork's version: the built-in never ran.
    const reviews = (await h.runs()).filter((r) => r.workflowName === "pr-review");
    expect(reviews).toHaveLength(1);
    expect(await engineVersions(h, "pr-review")).toEqual(["pr-review@1-fork.1"]);
    expect(h.github.submittedReviews(PR, { all: true }).map((r) => r.event)).toEqual(["APPROVE"]);

    const history = await h.recordHistory();
    const [fork] = history.runs.filter((r) => r.workflow === "pr-review");
    expect(fork!.executions.map((e) => e.skill)).toEqual(["pr-review:house-rules", "pr-review:review"]);
    expect(fork!.phases.map((p) => p.phase)).toEqual(["house-rules", "review", "post-review"]);
  });
});

// ── 3. a fork that changes its triggers ─────────────────────────────────────

const ISSUE = {
  number: 9,
  title: "Crash when the CSV export is empty",
  body: "Exporting a table with zero rows throws instead of producing an empty file.",
};

describe("e2e: a fork of issue-triage that reacts to a label instead of issue.opened", () => {
  let h: Harness;
  let triage: ScriptHandle;

  beforeAll(async () => {
    const source = await forkBuiltIn("issue-triage");
    // The operator's edit: the fork's whole `on:` is one label.
    const forked = editOnce(
      source,
      /\n {2}on: \[\n[\s\S]*?\n {2}\],\n/,
      '\n  on: [{ event: "issue.labeled", label: "triage-me" }],\n',
    );
    h = await startHarness({
      scenario: "overlay-fork-triggers",
      github: { issues: [ISSUE], existingLabels: ["bug", "triage-me"] },
      overlayFiles: { "workflows/issue-triage.ts": forked },
    });
    const repo = { owner: h.owner, repo: h.repo };
    triage = registerScript("triage", [
      {
        toolCalls: [{ name: "github_add_labels", args: { ...repo, issue_number: ISSUE.number, labels: ["bug"] } }],
        usage: usage(1500, 40),
      },
      {
        text: `Labelled #${ISSUE.number} as bug.\n\nTRIAGE_COMPLETE: repo=${h.fullName} triaged=1 labelled=1 commented=0`,
        usage: usage(1600, 30),
      },
    ]);
  }, 120_000);

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("ignores issue.opened and runs on the triage-me label", async () => {
    const r = { owner: h.owner, repo: h.repo };
    const before = h.dispatches.length;
    expect((await h.deliverWebhook("issues", issueOpened(r, ISSUE))).status).toBe(202);
    // The opened issue is dispatched and nothing runs: the fork no longer
    // reacts to it, and answer's classifier says it is not a question.
    const opened = await (async () => {
      for (const deadline = Date.now() + 60_000; Date.now() < deadline; ) {
        const hit = h.dispatches.slice(before).find((d) => d.type === "issue.opened");
        if (hit) return hit;
        await new Promise((res) => setTimeout(res, 50));
      }
      throw new Error("issue.opened was never dispatched");
    })();
    expect(opened.kind).toBe("ignored");
    expect(await h.runs()).toHaveLength(0);

    // Another label does nothing either; triage-me runs the fork.
    expect((await h.deliverWebhook("issues", issueLabeled(r, ISSUE, "bug"))).status).toBe(202);
    expect((await h.deliverWebhook("issues", issueLabeled(r, ISSUE, "triage-me"))).status).toBe(202);
    const run = await h.waitForRun((runs) => runs.find((x) => x.workflowName === "issue-triage" && done(x)), {
      label: "the forked issue-triage to finish",
    });
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    expect(await engineVersions(h, "issue-triage")).toEqual(["issue-triage@1-fork.1"]);
    triage.assertConsumed();
    expect(await h.runs()).toHaveLength(1);
    // A label matcher with no guard is not an autonomy stage: the build gate never saw it.
    expect(h.issueGates).toEqual([]);
    expect(h.github.labelsOn(ISSUE.number)).toContain("bug");

    const history = await h.recordHistory();
    expect(history.runs.map((x) => x.workflow)).toEqual(["issue-triage"]);
  });
});
