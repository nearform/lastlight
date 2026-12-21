/**
 * The durable ports' shell scripts (#435 Phase 2, slice 14):
 * `workflows/scripts/<workflow>/<name>.sh`, run by `ctx.bash(name, { script })`.
 *
 * - **Inventory.** Every script a port references exists, resolves through
 *   the layered asset resolver, carries its header contract, and is
 *   shellcheck-clean (skipped, by name, where `shellcheck` is not on PATH;
 *   GitHub's ubuntu runners ship it).
 * - **Layers.** An overlay forks a script by logical name; a repo's
 *   `.lastlight/` layer is never consulted for one.
 * - **Behaviour.** Each script run with `sh` in a temp checkout, its inputs
 *   staged as the orchestrator stages them (`.lastlight-scripts/<step>/`, an
 *   input file's path in its env var), against a fake `lastlight-facts`
 *   (`LASTLIGHT_FACTS_BIN`) that logs its argv. The expected stdout, exit code
 *   and files are what the inline commands these scripts replaced produced for
 *   the same inputs (checked side by side when the scripts were extracted).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAssetResolver, makeLayer } from "#src/workflows/loader.js";
import { ANALYSIS_SCRIPTS, analysisScript, siteGateScript } from "#src/workflows/durable/lib/pr-review-analysis.js";
import { GATE_SCRIPT, gateScript } from "#workflows/build.js";
import { PUSH_GATE_SCRIPT } from "#src/workflows/durable/lib/fix-loop.js";

const APP_ROOT = join(import.meta.dirname, "..", "..", "..");
const SCRIPTS_ROOT = join(APP_ROOT, "workflows", "scripts");
const NO_DISABLED = { workflows: [], crons: [], prompts: [], skills: [], agentContext: [] };
const builtIn = () => createAssetResolver([makeLayer("built-in", APP_ROOT)], NO_DISABLED);

/** Every script a port references. */
const PORT_SCRIPTS = [...new Set<string>([GATE_SCRIPT, PUSH_GATE_SCRIPT, ...Object.values(ANALYSIS_SCRIPTS)])].sort();

function listScripts(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) listScripts(p, out);
    else out.push(relative(SCRIPTS_ROOT, p));
  }
  return out.sort();
}

const onPath = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
const HAS_SHELLCHECK = onPath("shellcheck");
const HAS_TIMEOUT = onPath("timeout");

const temps: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("durable scripts: inventory", () => {
  it("every script a port references exists, resolves through the asset resolver, and nothing else ships", () => {
    expect(listScripts(SCRIPTS_ROOT)).toEqual(PORT_SCRIPTS);
    const resolver = builtIn();
    for (const name of PORT_SCRIPTS) {
      expect(resolver.resolveScriptPath(name)).toBe(join(SCRIPTS_ROOT, name));
      const text = resolver.loadScript(name);
      expect(text.startsWith("#!/bin/sh\n"), name).toBe(true);
      // The header contract: what it reads and what it promises.
      expect(text, name).toMatch(/# Inputs \(env/);
      expect(text, name).toMatch(/# Output contract:/);
    }
  });

  it.skipIf(!HAS_SHELLCHECK)(
    `every script is shellcheck-clean${HAS_SHELLCHECK ? "" : " (skipped: shellcheck is not on PATH)"}`,
    () => {
      const files = PORT_SCRIPTS.map((n) => join(SCRIPTS_ROOT, n));
      const r = spawnSync("shellcheck", ["--shell=sh", "--severity=style", ...files], { encoding: "utf8" });
      expect(r.stdout + r.stderr).toBe("");
      expect(r.status).toBe(0);
    },
  );

  it("a script name may not escape the scripts directory", () => {
    expect(() => builtIn().resolveScriptPath("../build.yaml")).toThrow(/escapes/);
    expect(() => builtIn().resolveScriptPath("/etc/passwd")).toThrow(/invalid/);
    expect(() => builtIn().resolveScriptPath("build/nope.sh")).toThrow(/Script not found: scripts\/build\/nope.sh/);
  });
});

describe("durable scripts: layers", () => {
  const layerWith = (text: string) => {
    const root = tempDir("ll-layer-");
    mkdirSync(join(root, "workflows", "scripts", "build"), { recursive: true });
    writeFileSync(join(root, "workflows", "scripts", "build", "guardrails-gate.sh"), text);
    return root;
  };

  it("an overlay forks a script by logical name", () => {
    const overlay = layerWith("#!/bin/sh\necho forked\n");
    const resolver = createAssetResolver([makeLayer("built-in", APP_ROOT), makeLayer("overlay", overlay)], NO_DISABLED);
    expect(resolver.loadScript(GATE_SCRIPT)).toBe("#!/bin/sh\necho forked\n");
    // Unforked scripts still come from the built-ins.
    expect(resolver.resolveScriptPath(PUSH_GATE_SCRIPT)).toBe(join(SCRIPTS_ROOT, PUSH_GATE_SCRIPT));
  });

  it("a repo's .lastlight/ layer is never consulted for a script (operator-owned, like workflow YAML)", () => {
    const repo = layerWith("#!/bin/sh\necho pwned\n");
    const resolver = createAssetResolver([makeLayer("built-in", APP_ROOT), makeLayer("repo", repo)], NO_DISABLED, {
      agentContextAdditiveOnly: true,
    });
    expect(resolver.loadScript(GATE_SCRIPT)).toBe(readFileSync(join(SCRIPTS_ROOT, GATE_SCRIPT), "utf8"));
    // …and a script only the repo has does not resolve at all.
    mkdirSync(join(repo, "workflows", "scripts", "extra"), { recursive: true });
    writeFileSync(join(repo, "workflows", "scripts", "extra", "x.sh"), "echo x\n");
    expect(() => resolver.loadScript("extra/x.sh")).toThrow(/Script not found/);
  });
});

describe("durable scripts: the ports' parameters", () => {
  it("build's gate: issueDir and gate.timeoutSeconds (empty when unset, as the YAML rendered them)", () => {
    expect(gateScript({ issueDir: ".lastlight/issue-1", gate: { timeoutSeconds: 600 } })).toEqual({
      script: GATE_SCRIPT,
      env: { ISSUE_DIR: ".lastlight/issue-1", GATE_TIMEOUT_SECONDS: "600" },
    });
    expect(gateScript({}).env).toEqual({ ISSUE_DIR: "", GATE_TIMEOUT_SECONDS: "" });
  });

  it("units: each harness-built document is an input file; an empty one is none", () => {
    expect(analysisScript("units", { priorReviewJson: '{"u":1}', riskRulesJson: "", specObligationsJson: { s: 1 } })).toEqual({
      script: "pr-review/units.sh",
      files: { PRIOR_REVIEW_FILE: '{"u":1}', RISK_RULES_FILE: "", SPEC_OBLIGATIONS_FILE: '{"s":1}' },
    });
  });

  it("site-plan: --pair only with a pair model; the site gate names its site", () => {
    expect(analysisScript("site-plan", { siteTop: 4 }, "").env).toEqual({ SITE_TOP: "4", SITE_PAIR: undefined });
    expect(analysisScript("site-plan", {}, "m/pair").env).toEqual({ SITE_TOP: undefined, SITE_PAIR: "1" });
    expect(siteGateScript("site-001")).toEqual({ script: "pr-review/site-gate.sh", env: { SITE_ID: "site-001" } });
  });
});

// ── Behaviour ────────────────────────────────────────────────────────────────

/** A fake `lastlight-facts`: logs its argv; FAKE_* env vars pick what it writes and how it exits. */
const FAKE_FACTS = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$1" in
  all) if [ -n "\${FAKE_ALL_WRITE:-}" ]; then while [ $# -gt 0 ]; do if [ "$1" = --out ]; then shift; echo '{"ok":1}' > "$1"; fi; shift; done; fi; exit "\${FAKE_EXIT:-0}";;
  units) if [ -n "\${FAKE_UNITS_WRITE:-}" ]; then echo '{"units":[1,2]}' > .lastlight/pr-review/units.json; fi; exit "\${FAKE_EXIT:-0}";;
  seed) if [ -n "\${FAKE_SEED_WRITE:-}" ]; then echo '{"o":1}' > .lastlight/pr-review/obligations.json; fi; exit "\${FAKE_EXIT:-0}";;
  discharge) if [ "$5" = "\${FAKE_DISCHARGE_FAIL:-none}" ]; then echo "bad $5"; exit 1; fi; exit 0;;
  *) echo "out $1 $2"; exit "\${FAKE_EXIT:-0}";;
esac
`;

interface RunResult {
  stdout: string;
  code: number | null;
  /** What the fake lastlight-facts was called with, one line per call. */
  argv: string[];
  /** Read a file the script wrote, relative to the checkout. */
  file(path: string): string;
  has(path: string): boolean;
}

/**
 * Run `script` as the orchestrator does: staged under the workspace root's
 * `.lastlight-scripts/<step>/` with its inputs beside it, `sh <path>`, cwd
 * the checkout (`<workspace>/repo`).
 */
function runScript(
  script: string,
  opts: { env?: Record<string, string>; files?: Record<string, string>; setup?: (checkout: string) => void } = {},
): RunResult {
  const workspace = tempDir("ll-script-");
  const checkout = join(workspace, "repo");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  opts.setup?.(checkout);
  const staged = join(workspace, ".lastlight-scripts", "step");
  mkdirSync(join(staged, "inputs"), { recursive: true });
  writeFileSync(join(staged, basename(script)), readFileSync(join(SCRIPTS_ROOT, script)));
  const env: Record<string, string> = { ...(opts.env ?? {}) };
  for (const [k, v] of Object.entries(opts.files ?? {})) {
    writeFileSync(join(staged, "inputs", k), v);
    env[k] = join(staged, "inputs", k);
  }
  const fake = join(workspace, "fake-facts");
  writeFileSync(fake, FAKE_FACTS);
  chmodSync(fake, 0o755);
  const log = join(workspace, "facts.log");
  const r = spawnSync("sh", [join(staged, basename(script))], {
    cwd: checkout,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LASTLIGHT_FACTS_BIN: fake, FAKE_LOG: log, ...env },
    encoding: "utf8",
  });
  return {
    stdout: r.stdout,
    code: r.status,
    argv: existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [],
    file: (p) => readFileSync(join(checkout, p), "utf8"),
    has: (p) => existsSync(join(checkout, p)),
  };
}

const ISSUE = ".lastlight/issue-1";
const gateEnv = (limit: string) => ({ ISSUE_DIR: ISSUE, GATE_TIMEOUT_SECONDS: limit });
const status = (text: string) => (checkout: string) => {
  mkdirSync(join(checkout, ISSUE), { recursive: true });
  writeFileSync(join(checkout, ISSUE, "status.md"), text);
};
const gateFile = (body: string) => (checkout: string) => writeFileSync(join(checkout, ".git", "lastlight-gate.sh"), body);

describe("build/guardrails-gate.sh", () => {
  it("READY already verified: passes without running anything", () => {
    const r = runScript(GATE_SCRIPT, { env: gateEnv("60"), setup: status("x: 1\nguardrails_status: READY\n") });
    expect([r.code, r.stdout]).toEqual([0, "READY — guardrails already verified (the full test suite passed on an earlier run)\n"]);
    expect(r.has(`${ISSUE}/guardrails-report.md`)).toBe(false);
  });

  it("BOOTSTRAP with no gate script waives the suite; with one, the suite runs", () => {
    const waived = runScript(GATE_SCRIPT, { env: gateEnv("60"), setup: status("guardrails_status: BOOTSTRAP\n") });
    expect([waived.code, waived.stdout]).toEqual([0, "READY — bootstrap build: no test suite to gate yet (the executor establishes it)\n"]);
    const ran = runScript(GATE_SCRIPT, {
      env: gateEnv("60"),
      setup: (c) => (status("guardrails_status: BOOTSTRAP\n")(c), gateFile("echo ran\n")(c)),
    });
    expect(ran.stdout).toMatch(/^READY — full test suite passed \(exit 0\) in \d+s\n$/);
  });

  it("a missing gate script is BLOCKED, recorded in status.md and the report", () => {
    const r = runScript(GATE_SCRIPT, { env: gateEnv("60") });
    expect([r.code, r.stdout]).toEqual([0, "BLOCKED — guardrails did not produce a gate command (.git/lastlight-gate.sh is missing)\n"]);
    expect(r.file(`${ISSUE}/status.md`)).toBe("guardrails_status: BLOCKED\n");
    expect(r.file(`${ISSUE}/guardrails-report.md`)).toBe(
      "\n## Full test suite gate (run by the harness)\n\n- Verdict: BLOCKED — guardrails did not produce a gate command (.git/lastlight-gate.sh is missing)\n",
    );
  });

  it("an unset or non-numeric limit is BLOCKED", () => {
    for (const limit of ["", "abc"]) {
      const r = runScript(GATE_SCRIPT, { env: gateEnv(limit), setup: gateFile("echo ran\n") });
      expect([r.code, r.stdout]).toEqual([0, `BLOCKED — gate.timeoutSeconds is not set in the run context (got '${limit}')\n`]);
    }
  });

  it("a passing suite is READY: status.md keeps its other lines, the report carries the command and the output tail", () => {
    const r = runScript(GATE_SCRIPT, {
      env: gateEnv("60"),
      setup: (c) => (status("a: b\nguardrails_status: BLOCKED\n")(c), gateFile("echo tests ok\n")(c)),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^READY — full test suite passed \(exit 0\) in \d+s\n$/);
    expect(r.file(`${ISSUE}/status.md`)).toBe("a: b\nguardrails_status: READY\n");
    const report = r.file(`${ISSUE}/guardrails-report.md`);
    expect(report).toContain("- Command (`.git/lastlight-gate.sh`):\n```sh\necho tests ok\n```\n");
    expect(report).toMatch(/- Exit code: 0 · duration: \d+s · limit: gate\.timeoutSeconds=60s\n/);
    expect(report).toContain("tests ok\n```\n");
    expect(r.file(".git/lastlight-gate.log")).toContain("tests ok\n");
  });

  it("a failing suite is BLOCKED with its exit code and the last lines of its output", () => {
    const r = runScript(GATE_SCRIPT, { env: gateEnv("60"), setup: gateFile("echo boom; exit 3\n") });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^BLOCKED — full test suite failed \(exit 3\)\n\nLast 60 lines of output:\n(.*\n)?boom\n$/);
    expect(r.file(`${ISSUE}/status.md`)).toBe("guardrails_status: BLOCKED\n");
  });

  it.skipIf(!HAS_TIMEOUT)(
    `a suite past gate.timeoutSeconds is BLOCKED as a timeout${HAS_TIMEOUT ? "" : " (skipped: no coreutils timeout on this host)"}`,
    () => {
      const r = runScript(GATE_SCRIPT, { env: gateEnv("1"), setup: gateFile("sleep 5\n") });
      expect(r.stdout).toMatch(/^BLOCKED — full test suite did not finish within gate\.timeoutSeconds \(1s\)/);
    },
  );
});

describe("fix/push-gate.sh", () => {
  const verify = (body: string) => (c: string) => writeFileSync(join(c, ".git", "lastlight-verify.sh"), body);

  it("no gate script is RED", () => {
    const r = runScript(PUSH_GATE_SCRIPT);
    expect([r.code, r.stdout]).toEqual([1, "no .git/lastlight-verify.sh — gate=skipped, treated as RED\n"]);
  });

  it("the agent's gate decides: its stdout and its exit code", () => {
    expect(runScript(PUSH_GATE_SCRIPT, { setup: verify("echo red; exit 4\n") })).toMatchObject({ code: 4, stdout: "red\n" });
    expect(runScript(PUSH_GATE_SCRIPT, { setup: verify("echo green\n") })).toMatchObject({ code: 0, stdout: "green\n" });
  });
});

describe("pr-review/facts.sh", () => {
  const facts = { REPO_SLUG: "acme/widget", BASE_BRANCH: "main" };
  const gitRepo = (c: string) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: c, stdio: "ignore" });
    rmSync(join(c, ".git"), { recursive: true, force: true });
    git("init", "-q", "-b", "main", ".");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  };

  it("no merge base writes a VALID coverage:none envelope naming the repo and the base", () => {
    const r = runScript("pr-review/facts.sh", { env: facts });
    expect([r.code, r.stdout]).toEqual([0, "facts: no merge base — wrote a coverage:none envelope\n"]);
    expect(r.argv).toEqual([]);
    const env = JSON.parse(r.file(".lastlight/pr-review/facts.json"));
    expect(env).toMatchObject({ version: 2, repo: "acme/widget", baseSha: "unknown", headSha: "unknown", coverage: "none" });
    expect(env.degraded[0].reason).toMatch(/^no merge base between origin\/main and HEAD/);
  });

  it("runs `all` over the merge base, and reports the staged diff", () => {
    let base = "";
    const r = runScript("pr-review/facts.sh", {
      env: { ...facts, FAKE_ALL_WRITE: "1" },
      setup: (c) => {
        gitRepo(c);
        base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: c, encoding: "utf8" }).trim();
        mkdirSync(join(c, ".lastlight/pr-review/diff"), { recursive: true });
        writeFileSync(join(c, ".lastlight/pr-review/diff/index.md"), "x");
        writeFileSync(join(c, ".lastlight/pr-review/diff/a.patch"), "p");
      },
    });
    expect(r.code).toBe(0);
    expect(r.argv).toEqual([`all --repo . --base ${base} --head HEAD --out .lastlight/pr-review/facts.json --stage-diff --never-fail`]);
    expect(r.stdout).toMatch(new RegExp(`^facts: +9 bytes, base ${base}\\nfacts: staged +1 per-file patch\\(es\\) under \\.lastlight/pr-review/diff/\\n$`));
  });

  it("a process that dies writes the fallback, with the resolved base", () => {
    let base = "";
    const r = runScript("pr-review/facts.sh", {
      env: { ...facts, FAKE_EXIT: "1" },
      setup: (c) => {
        gitRepo(c);
        base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: c, encoding: "utf8" }).trim();
      },
    });
    const env = JSON.parse(r.file(".lastlight/pr-review/facts.json"));
    expect(env).toMatchObject({ repo: "acme/widget", baseSha: base, headSha: base, coverage: "none" });
    expect(env.degraded[0].reason).toMatch(/^the analysis process died/);
    expect(r.stdout).toMatch(/\nfacts: NO staged diff — every investigator will have to derive the range itself\n$/);
  });
});

describe("pr-review/seed.sh", () => {
  it("defaults: minimal contract, backstop 48, no --mint", () => {
    const r = runScript("pr-review/seed.sh");
    expect(r.argv).toEqual(["seed --facts .lastlight/pr-review/facts.json --out .lastlight/pr-review/obligations.json --contract minimal --max-obligations 48"]);
    expect([r.code, r.stdout]).toEqual([0, "seed: contract minimal backstop 48 mint none\nseed: obligations.json MISSING — every unit will be cut with no obligation\n"]);
    expect(r.has(".lastlight/pr-review/hypotheses")).toBe(true);
  });

  it("the configured contract, backstop and mint", () => {
    const r = runScript("pr-review/seed.sh", { env: { OBLIGATION_CONTRACT: "full", MAX_OBLIGATIONS: "12", MINT: "a,b", FAKE_SEED_WRITE: "1" } });
    expect(r.argv).toEqual([
      "seed --facts .lastlight/pr-review/facts.json --out .lastlight/pr-review/obligations.json --contract full --max-obligations 12 --mint a,b",
    ]);
    expect(r.stdout).toMatch(/^seed: contract full backstop 12 mint a,b\nseed: obligations\.json +8 bytes\n$/);
  });
});

describe("pr-review/units.sh", () => {
  it("no inputs, nothing written by the CLI: the coverage:none fallback with an empty units array", () => {
    const r = runScript("pr-review/units.sh");
    expect(r.argv).toEqual(["units --dir .lastlight/pr-review --repo . --never-fail"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^units: no spec obligations for this PR\nunits: exit 0, 0 unit\(s\), +\d+ bytes\n$/);
    expect(JSON.parse(r.file(".lastlight/pr-review/units.json"))).toMatchObject({ coverage: "none", units: [] });
    expect(r.has(".lastlight/pr-review/prior-review.json")).toBe(false);
  });

  it("copies each input file (plus a newline), scopes by risk rules, and clears the last head's documents first", () => {
    const prior = JSON.stringify({ units: [{ id: "u1" }] });
    const r = runScript("pr-review/units.sh", {
      env: { FAKE_UNITS_WRITE: "1" },
      files: { PRIOR_REVIEW_FILE: prior, RISK_RULES_FILE: '{"rules":[1]}', SPEC_OBLIGATIONS_FILE: '{"spec":"x y"}' },
      setup: (c) => {
        mkdirSync(join(c, ".lastlight/pr-review"), { recursive: true });
        writeFileSync(join(c, ".lastlight/pr-review/units.json"), "stale");
      },
    });
    expect(r.argv).toEqual(["units --dir .lastlight/pr-review --repo . --risk-rules .lastlight/pr-review/risk-rules.json --never-fail"]);
    expect(r.file(".lastlight/pr-review/prior-review.json")).toBe(`${prior}\n`);
    expect(r.file(".lastlight/pr-review/risk-rules.json")).toBe('{"rules":[1]}\n');
    expect(r.file(".lastlight/pr-review/spec-obligations.json")).toBe('{"spec":"x y"}\n');
    expect(r.stdout).toMatch(
      /^units: re-review — scoping against the last review's units\nunits: spec obligations written, +15 bytes\nunits: exit 0, 2 unit\(s\), +\d+ bytes\n$/,
    );
  });

  it("removes a findings.json it did not write, so only this run's site-finalize can supply one", () => {
    const r = runScript("pr-review/units.sh", {
      setup: (c) => {
        mkdirSync(join(c, ".lastlight/pr-review"), { recursive: true });
        writeFileSync(join(c, ".lastlight/pr-review/findings.json"), '{"event":"APPROVE","findings":[]}');
      },
    });
    expect(r.code).toBe(0);
    expect(r.has(".lastlight/pr-review/findings.json")).toBe(false);
  });

  it("a CLI that exits non-zero without writing leaves the fallback naming its exit code", () => {
    const r = runScript("pr-review/units.sh", { env: { FAKE_EXIT: "2" } });
    expect(JSON.parse(r.file(".lastlight/pr-review/units.json")).degraded[0].reason).toMatch(/^the units process exited 2 without writing/);
    expect(r.code).toBe(0);
  });
});

describe("pr-review/units-ingest.sh", () => {
  it("ingests, then reports discharge per family (`spec` ungraded)", () => {
    const r = runScript("pr-review/units-ingest.sh");
    expect(r.argv).toEqual([
      "units-ingest --dir .lastlight/pr-review --never-fail",
      ...["contract", "enforcement", "security", "state"].map((f) => `discharge --dir .lastlight/pr-review --family ${f}`),
      "discharge --dir .lastlight/pr-review --family spec --ungraded",
    ]);
    expect([r.code, r.stdout]).toEqual([
      0,
      "out units-ingest --dir\n" + ["contract", "enforcement", "security", "state", "spec"].map((f) => `discharge ${f}: ok\n`).join(""),
    ]);
  });

  it("a dead ingest and an unsatisfied family are reported, never failed on", () => {
    const r = runScript("pr-review/units-ingest.sh", { env: { FAKE_EXIT: "1", FAKE_DISCHARGE_FAIL: "spec" } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      "out units-ingest --dir\n" +
        "units-ingest: the ingest process died — hypotheses/ holds whatever it wrote before; site-plan reads what is there\n" +
        ["contract", "enforcement", "security", "state"].map((f) => `discharge ${f}: ok\n`).join("") +
        "discharge spec: NOT satisfied\nbad spec\n",
    );
  });
});

describe("pr-review/site-plan.sh", () => {
  it("passes --top and --pair only when set", () => {
    expect(runScript("pr-review/site-plan.sh").argv).toEqual(["sites --plan --dir .lastlight/pr-review --never-fail"]);
    const r = runScript("pr-review/site-plan.sh", { env: { SITE_TOP: "4", SITE_PAIR: "1" } });
    expect(r.argv).toEqual(["sites --plan --top 4 --pair --dir .lastlight/pr-review --never-fail"]);
    expect(r.code).toBe(0);
  });
});

describe("pr-review: merge, site-finalize, reconcile (always exit 0)", () => {
  const cases = [
    ["merge", "sites --merge --dir .lastlight/pr-review --repo . --never-fail", 'MERGE NOT AVAILABLE — `lastlight-facts sites --merge` failed. Write {"items": []}.\n'],
    ["site-finalize", "sites --finalize --dir .lastlight/pr-review --repo .", "site-finalize: sites --finalize failed; reconcile's floor files every hypothesis internal\n"],
    ["reconcile", "findings --dir .lastlight/pr-review --repair", "reconcile: could not repair findings.json; it stands as site-finalize wrote it\n"],
  ] as const;
  for (const [name, argv, failure] of cases) {
    it(`${name}: the CLI's stdout, or one line when it fails`, () => {
      const ok = runScript(`pr-review/${name}.sh`);
      expect([ok.code, ok.argv]).toEqual([0, [argv]]);
      expect(ok.stdout).toBe(`out ${argv.split(" ").slice(0, 2).join(" ")}\n`);
      const failed = runScript(`pr-review/${name}.sh`, { env: { FAKE_EXIT: "3" } });
      expect([failed.code, failed.stdout]).toEqual([0, `out ${argv.split(" ").slice(0, 2).join(" ")}\n${failure}`]);
    });
  }
});

describe("pr-review gates: the CLI's verdict is the exit code", () => {
  it("site-gate checks its site", () => {
    const ok = runScript("pr-review/site-gate.sh", { env: { SITE_ID: "site-001" } });
    expect([ok.code, ok.argv]).toEqual([0, ["sites --check site-001 --dir .lastlight/pr-review --repo ."]]);
    expect(runScript("pr-review/site-gate.sh", { env: { SITE_ID: "site-001", FAKE_EXIT: "1" } }).code).toBe(1);
  });

  it("select-gate checks the selection", () => {
    const ok = runScript("pr-review/select-gate.sh");
    expect([ok.code, ok.argv]).toEqual([0, ["sites --check-select --dir .lastlight/pr-review"]]);
    expect(runScript("pr-review/select-gate.sh", { env: { FAKE_EXIT: "1" } }).code).toBe(1);
  });
});
