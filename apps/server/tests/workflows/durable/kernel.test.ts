/**
 * The durable kernel (#435, decision 22) on the in-memory engine: what each
 * `ctx` method records, how it behaves on replay, and the failure rules.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DuplicateStepNameError,
  MAX_QUOTA_RESUMES,
  StepTimeoutError,
  defineWorkflow,
  readStatusLine,
  runMiddleware,
  quotaNotBefore,
  usageLimitNotBefore,
  type SandboxSessionPort,
  type WorkflowContext,
  type WorkflowOutcome,
} from "lastlight-workflow-engine/durable";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";

const options = z.object({ gate: z.boolean().default(false) });
type Ctx = WorkflowContext<z.output<typeof options>>;

/** A one-off workflow around `body`. */
function wf(body: (ctx: Ctx) => Promise<Partial<WorkflowOutcome> | void>) {
  return defineWorkflow({
    name: "kernel-test",
    version: "1",
    options,
    policy: { gitAccess: "read", workspace: "per-run" },
    run: async (ctx) => ({ success: true, summary: "done", ...(await body(ctx)) }),
  });
}
const harness = (body: (ctx: Ctx) => Promise<Partial<WorkflowOutcome> | void>, opts: WorkflowTestOptions = {}) =>
  workflowTest(wf(body), opts);

describe("ctx.agent", () => {
  it("renders the prompt over the run vars and records the turn under its step name", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("architect", { prompt: "prompts/architect.md", vars: { extra: "x" } });
        return { summary: r.output };
      },
      {
        vars: { owner: "acme", repo: "app" },
        prompts: { "prompts/architect.md": "Plan {{owner}}/{{repo}} ({{extra}})" },
        agents: { architect: "STATUS: OK" },
      },
    );
    const r = await t.run();
    expect(r.outcome?.summary).toBe("STATUS: OK");
    expect(t.calls).toEqual([expect.objectContaining({ kind: "agent", step: "architect", text: "Plan acme/app (x)" })]);
    expect(t.calls[0].config.telemetry?.phaseName).toBe("architect");
  });

  it("lists only the named context keys in a skill-only step's prompt, in order, skipping empty ones", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("triage", { skills: ["issue-triage"], context: ["repo", "issueNumber", "missing", "empty", "labels"] });
        return { summary: r.output };
      },
      {
        vars: {
          owner: "acme",
          repo: "app",
          issueNumber: 7,
          empty: "",
          labels: ["bug"],
          body: "raw user text",
          _triggerType: "webhook",
          timeouts: { agentSeconds: 1 },
        },
        agents: { triage: "ok" },
      },
    );
    await t.run();
    expect(t.calls[0].text).toBe(
      'Use the **issue-triage** skill to handle this request.\nContext:\nrepo: app\nissueNumber: 7\nlabels: ["bug"]',
    );
  });

  it("fails a skill-only step that names no context keys, rather than dumping every run var", async () => {
    const t = harness(async (ctx) => void (await ctx.agent("triage", { skills: ["issue-triage"] })), {
      vars: { owner: "acme" },
      agents: { triage: "ok" },
    });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/must name its context keys/);
    expect(t.calls).toHaveLength(0);
  });

  it("returns a failed turn as a value, never a throw, and does not retry it", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("architect", { prompt: "p" });
        return { success: r.success, summary: r.error ?? "" };
      },
      { agents: { architect: { success: false, error: "the agent gave up" } } },
    );
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "the agent gave up" });
    expect(t.calls).toHaveLength(1);
  });

  it("retries a THROWING turn twice in total, then fails the run", async () => {
    const t = harness(async (ctx) => void (await ctx.agent("architect", { prompt: "p" })), {
      agents: { architect: new Error("sandbox provisioning failed") },
    });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/architect.*2 attempt.*sandbox provisioning failed/);
    expect(t.calls).toHaveLength(2);
  });

  it("parses a successful turn into a typed value, and a parse throw becomes parseError", async () => {
    const parse = (out: string) => {
      const status = readStatusLine(out, ["OK", "BLOCKED"] as const);
      if (!status) throw new Error("no status line");
      return status;
    };
    const t = harness(
      async (ctx) => {
        const a = await ctx.agent("a", { prompt: "p", parse });
        const b = await ctx.agent("b", { prompt: "p", parse });
        return { summary: `${a.value}|${b.value}|${b.parseError}` };
      },
      { agents: { a: "noise\nBLOCKED: missing creds", b: "I quote BLOCKED but print no status" } },
    );
    expect((await t.run()).outcome?.summary).toBe("BLOCKED|undefined|no status line");
  });

  it("parses the RECORDED output on replay, so a parse fix reaches a parked run", async () => {
    let parse = (out: string) => out.split(":")[0];
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("a", { prompt: "p", parse: (o) => parse(o) });
        await ctx.approval("go", { summary: "s" });
        return { summary: String(r.value) };
      },
      { agents: { a: "VERDICT: ship" } },
    );
    expect((await t.run()).status).toBe("parked");
    parse = (out) => out.split(":")[1].trim();
    expect((await t.approve("go")).outcome?.summary).toBe("ship");
    expect(t.calls).toHaveLength(1);
  });

  it("passes the step's abort signal to the agent port", async () => {
    let signal: AbortSignal | undefined;
    const t = harness(async (ctx) => void (await ctx.agent("a", { prompt: "p" })), {
      agents: {
        a: (call) => {
          signal = call.opts.signal;
          return "ok";
        },
      },
    });
    await t.run();
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("parks a usage-limited turn through admission, then resumes it under <name>:resume:1", async () => {
    const resetAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("architect", { prompt: "p" });
        return { summary: r.output };
      },
      {
        agents: {
          architect: { success: false, stopReason: "usage_limit", usageLimitResetAt: resetAt },
          "architect:resume:1": "STATUS: OK",
        },
      },
    );
    const parked = await t.run();
    expect(parked.status).toBe("parked");
    expect(t.parks).toEqual([{ key: "architect:usage-limit:1", notBefore: expect.any(String) }]);
    const done = await t.admit("architect:usage-limit:1");
    expect(done.outcome?.summary).toBe("STATUS: OK");
    expect(t.executed()).toEqual([
      "architect",
      "admit:architect:usage-limit:1:park",
      "admit:architect:usage-limit:1:check",
      "architect:resume:1",
    ]);
  });
});

describe("declared assets (#435 Phase 6, decision 9)", () => {
  const declaring = (body: (ctx: Ctx) => Promise<unknown>) =>
    defineWorkflow({
      name: "declares-assets",
      version: "1",
      options,
      policy: { gitAccess: "read", workspace: "per-run" },
      assets: { prompts: ["prompts/known.md"], skills: ["known-skill"] },
      run: async (ctx) => {
        await body(ctx);
        return { success: true, summary: "done" };
      },
    });

  it("runs an agent step whose prompt and skills are declared", async () => {
    const t = workflowTest(
      declaring((ctx) => ctx.agent("plan", { prompt: "prompts/known.md", skills: ["known-skill"] })),
      { prompts: { "prompts/known.md": "hi" }, agents: { plan: "ok" } },
    );
    expect((await t.run()).status).toBe("completed");
  });

  it("fails the run at an undeclared prompt, naming the workflow, step and prompt, before the turn runs", async () => {
    const t = workflowTest(declaring((ctx) => ctx.agent("plan", { prompt: "prompts/other.md" })), { agents: { plan: "ok" } });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(r.error).toContain(
      'workflow "declares-assets" step "plan" uses prompt "prompts/other.md", which is not declared in its assets',
    );
    expect(t.calls).toEqual([]);
  });

  it("fails the run at an undeclared skill", async () => {
    const t = workflowTest(
      declaring((ctx) => ctx.agent("triage", { skills: ["known-skill", "stray-skill"], context: ["repo"] })),
      { agents: { triage: "ok" } },
    );
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(r.error).toContain('uses skill "stray-skill"');
    expect(t.calls).toEqual([]);
  });

  it("checks nothing for a workflow that declares no assets", async () => {
    const t = harness((ctx) => ctx.agent("plan", { prompt: "prompts/anything.md" }).then(() => undefined), { agents: { plan: "ok" } });
    expect((await t.run()).status).toBe("completed");
  });
});

describe("a ResourceQuota rejection (error_quota) is deferred capacity, not a failure", () => {
  it("parks a quota-rejected agent turn through admission with a backoff, then resumes it under <name>:resume:1", async () => {
    const before = Date.now();
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("architect", { prompt: "p" });
        return { success: r.success, summary: r.output };
      },
      {
        agents: {
          architect: { success: false, stopReason: "error_quota", error: "exceeded quota: pods" },
          "architect:resume:1": "STATUS: OK",
        },
      },
    );
    const parked = await t.run();
    expect(parked.status).toBe("parked");
    expect(t.parks).toEqual([{ key: "architect:quota:1", notBefore: expect.any(String) }]);
    // Held back at least the first backoff step, so a rejected pod is not retried hot.
    expect(Date.parse(t.parks[0].notBefore!)).toBeGreaterThanOrEqual(before + 30_000);
    const done = await t.admit("architect:quota:1");
    expect(done.outcome).toEqual({ success: true, summary: "STATUS: OK" });
    expect(t.executed()).toEqual([
      "architect",
      "admit:architect:quota:1:park",
      "admit:architect:quota:1:check",
      "architect:resume:1",
    ]);
  });

  it("parks a quota-rejected command the same way", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.bash("gate", "make test");
        return { success: r.success, summary: r.output };
      },
      {
        bash: {
          gate: { success: false, stopReason: "error_quota", error: "exceeded quota: pods" },
          "gate:resume:1": { success: true, output: "green" },
        },
      },
    );
    expect((await t.run()).status).toBe("parked");
    expect(t.parks.map((p) => p.key)).toEqual(["gate:quota:1"]);
    expect((await t.admit("gate:quota:1")).outcome).toEqual({ success: true, summary: "green" });
  });

  it("a sandbox session whose provisioning is quota-rejected parks the turn, then provisions again on resume", async () => {
    let opens = 0;
    const t = harness(
      async (ctx) =>
        ctx.sandboxSession("lanes", {}, async (s) => {
          const r = await s.agent("lane", { prompt: "p" });
          return { success: r.success, summary: r.output };
        }),
      {
        agents: { "lane:resume:1": "STATUS: OK" },
        services: {
          sessions: {
            async open() {
              opens++;
              if (opens === 1) throw Object.assign(new Error("exceeded quota: pods"), { stopReason: "error_quota" });
              return {
                runAgent: async () => ({ success: true, output: "STATUS: OK", turns: 1, durationMs: 1 }),
                runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 1 }),
                close: async () => {},
              };
            },
          },
        },
      },
    );
    expect((await t.run()).status).toBe("parked");
    expect(t.parks.map((p) => p.key)).toEqual(["lane:quota:1"]);
    expect((await t.admit("lane:quota:1")).outcome).toEqual({ success: true, summary: "STATUS: OK" });
    expect(opens).toBe(2);
  });

  it("a quota park and a usage-limit park on one step share the resume counter, so every name is unique", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("architect", { prompt: "p" });
        return { summary: r.output };
      },
      {
        agents: {
          architect: { success: false, stopReason: "error_quota" },
          "architect:resume:1": { success: false, stopReason: "usage_limit" },
          "architect:resume:2": "STATUS: OK",
        },
      },
    );
    await t.run();
    await t.admit("architect:quota:1");
    const done = await t.admit("architect:usage-limit:2");
    expect(done.outcome?.summary).toBe("STATUS: OK");
    expect(t.parks.map((p) => p.key)).toEqual(["architect:quota:1", "architect:usage-limit:2"]);
  });

  it("gives up after MAX_QUOTA_RESUMES parks and returns the rejection as the turn's result", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("architect", { prompt: "p" });
        return { success: r.success, summary: r.stopReason ?? "" };
      },
      {
        agents: Object.fromEntries(
          ["architect", ...Array.from({ length: MAX_QUOTA_RESUMES }, (_, i) => `architect:resume:${i + 1}`)].map((n) => [
            n,
            { success: false, stopReason: "error_quota" },
          ]),
        ),
      },
    );
    let snap = await t.run();
    for (let n = 1; n <= MAX_QUOTA_RESUMES; n++) {
      expect(snap.status).toBe("parked");
      snap = await t.admit(`architect:quota:${n}`);
    }
    expect(snap.outcome).toEqual({ success: false, summary: "error_quota" });
    expect(t.parks).toHaveLength(MAX_QUOTA_RESUMES);
  });
});

describe("quotaNotBefore", () => {
  const now = Date.UTC(2026, 0, 1);
  const at = (ms: number) => new Date(now + ms).toISOString();
  it("backs off from 30 s, doubling", () => {
    expect(quotaNotBefore(1, now)).toBe(at(30_000));
    expect(quotaNotBefore(2, now)).toBe(at(60_000));
    expect(quotaNotBefore(3, now)).toBe(at(120_000));
  });
  it("waits at most 5 minutes", () => expect(quotaNotBefore(20, now)).toBe(at(300_000)));
});

describe("usageLimitNotBefore", () => {
  const now = Date.UTC(2026, 0, 1);
  const at = (ms: number) => new Date(now + ms).toISOString();
  it("waits until the reported reset", () => expect(usageLimitNotBefore(at(2 * 3_600_000), now)).toBe(at(2 * 3_600_000)));
  it("waits at least 5 minutes", () => expect(usageLimitNotBefore(at(1_000), now)).toBe(at(5 * 60_000)));
  it("waits at most 7 days", () => expect(usageLimitNotBefore(at(30 * 86_400_000), now)).toBe(at(7 * 86_400_000)));
  it("waits 1 hour when the reset is unknown", () => expect(usageLimitNotBefore(undefined, now)).toBe(at(3_600_000)));
});

describe("ctx.bash and ctx.step", () => {
  it("renders the command and returns a non-zero exit as a value", async () => {
    const t = harness(
      async (ctx) => {
        const r = await ctx.bash("check", "test -f {{file}}", { vars: { file: "out.json" } });
        return { success: r.success, summary: r.output };
      },
      { bash: { check: { success: false, output: "exit 1" } } },
    );
    expect((await t.run()).outcome).toEqual({ success: false, summary: "exit 1" });
    expect(t.calls[0].text).toBe("test -f out.json");
  });

  it("a command template makes every var ONE shell word: event text is never shell syntax", async () => {
    const hostile = {
      branch: "x; echo injected",
      title: "it's $(echo sub) `echo tick` \"q\" && echo and",
      sub: "{{branch}}",
      safe: "feature/ok-1.2",
      empty: "",
    };
    const t = harness(
      async (ctx) => {
        await ctx.bash("check", "printf '%s\\n' {{branch}} -- {{title}} {{sub}} {{safe}} [{{empty}}]", { vars: hostile });
        return { success: true, summary: "" };
      },
      { bash: { check: { success: true, output: "" } } },
    );
    await t.run();
    const cmd = t.calls[0].text;
    expect(cmd).toBe(
      "printf '%s\\n' 'x; echo injected' -- 'it'\\''s $(echo sub) `echo tick` \"q\" && echo and' '{{branch}}' feature/ok-1.2 []",
    );
    // What a POSIX shell makes of it: each value arrives as one literal argument.
    const lines = execFileSync("sh", ["-c", cmd], { encoding: "utf8" }).split("\n").slice(0, -1);
    expect(lines).toEqual([hostile.branch, "--", hostile.title, "{{branch}}", hostile.safe, "[]"]);
  });

  it("a script reference runs the file's bytes UNRENDERED, its parameters as env and input files", async () => {
    const specs: unknown[] = [];
    const t = harness(
      async (ctx) => {
        const r = await ctx.bash("gate", {
          script: "build/gate.sh",
          env: { ISSUE_DIR: ".lastlight/issue-1", LIMIT: 600, FLAG: undefined },
          files: { PRIOR_FILE: '{"a":1}', EMPTY_FILE: "", ABSENT_FILE: undefined },
        });
        return { success: r.success, summary: r.output };
      },
      {
        scripts: { "build/gate.sh": "echo {{owner}} $ISSUE_DIR" },
        vars: { owner: "acme" },
        bash: { gate: (call) => (specs.push(call.text), "READY") },
      },
    );
    expect((await t.run()).outcome).toEqual({ success: true, summary: "READY" });
    expect(specs).toEqual(["script build/gate.sh\nISSUE_DIR=.lastlight/issue-1\nLIMIT=600\nPRIOR_FILE=<file, 7 chars>"]);
  });

  it("fails the run at a multi-line script env value on every backend, before it runs, pointing at files:", async () => {
    for (const bad of ["auth\nlogin", "a\rb", "a\0b"]) {
      const t = harness(
        async (ctx) => void (await ctx.bash("hotspots", { script: "issue-triage/hotspots.sh", env: { TERMS: bad } })),
        { bash: { hotspots: "ok" } },
      );
      const r = await t.run();
      expect(r.status).toBe("failed");
      expect(r.error).toContain('env value for "TERMS" contains a newline');
      expect(r.error).toContain("files: { TERMS: … }");
      // Thrown outside the step: never retried, nothing ran or recorded.
      expect(t.calls).toEqual([]);
      expect(t.engine.attempts.filter((a) => a.name === "hotspots")).toEqual([]);
    }
  });

  it("fails the run at a script env or input-file name that is not UPPER_SNAKE", async () => {
    for (const ref of [
      { script: "x.sh", env: { terms: "a" } },
      { script: "x.sh", files: { "my-file": "a\nb" } },
    ]) {
      const t = harness(async (ctx) => void (await ctx.bash("check", ref)), { bash: { check: "ok" } });
      const r = await t.run();
      expect(r.status).toBe("failed");
      expect(r.error).toContain("must be UPPER_SNAKE");
      expect(t.calls).toEqual([]);
    }
  });

  it("multi-line data passes as an input file, and a template-string command is not checked", async () => {
    const t = harness(
      async (ctx) => {
        await ctx.bash("hotspots", { script: "issue-triage/hotspots.sh", env: { LIMIT: 5 }, files: { TERMS: "auth\nlogin" } });
        await ctx.bash("inline", "printf 'a\\nb'");
      },
      { bash: { hotspots: "ok", inline: "ok" } },
    );
    expect((await t.run()).status).toBe("completed");
    expect(t.calls.map((c) => c.step)).toEqual(["hotspots", "inline"]);
  });

  it("a script's bytes come from services.scripts (the run's snapshot) before the asset loader", async () => {
    let spec: { kind: string; source?: string; name?: string } | undefined;
    const t = harness(async (ctx) => void (await ctx.bash("site-review_branch_a:check", { script: "x.sh" })), {
      services: {
        scripts: { load: async (runId, path) => `# snapshot of ${path} for ${runId}` },
        agent: {
          runAgent: async () => ({ success: true, output: "", turns: 1, durationMs: 0 }),
          runCommand: async (s) => ((spec = s as never), { success: true, output: "", turns: 0, durationMs: 0 }),
        },
      },
    });
    await t.run();
    // The staging key is the step name made path-safe.
    expect(spec).toMatchObject({ kind: "file", name: "site-review_branch_a_check", source: "# snapshot of x.sh for test-kernel-test" });
  });

  it("retries a throwing ctx.step three times in total by default", async () => {
    let calls = 0;
    const t = harness(async (ctx) => {
      await ctx.step("github", async () => {
        calls++;
        throw new Error("502 from GitHub");
      });
    });
    expect((await t.run()).status).toBe("failed");
    expect(calls).toBe(3);
  });

  it("a deployment's services.retry replaces the kind's default cap, and a per-call policy still wins", async () => {
    let calls = 0;
    const throwing = async () => {
      calls++;
      throw new Error("502 from GitHub");
    };
    const deployment = { services: { retry: { step: { maximumAttempts: 5, initialInterval: "1ms" } } } };
    expect((await harness(async (ctx) => void (await ctx.step("github", throwing)), deployment).run()).status).toBe("failed");
    expect(calls).toBe(5);

    calls = 0;
    await harness(
      async (ctx) => void (await ctx.step("github", throwing, { retry: { maximumAttempts: 2 } })),
      deployment,
    ).run();
    expect(calls).toBe(2);
  });

  it("a per-call retry policy overrides the kind's default", async () => {
    let calls = 0;
    const t = harness(async (ctx) => {
      await ctx.step(
        "once",
        async () => {
          calls++;
          throw new Error("no");
        },
        { retry: { maximumAttempts: 1 } },
      );
    });
    await t.run();
    expect(calls).toBe(1);
  });

  it("times out a step that outlives timeoutMs, aborting its signal", async () => {
    let reason: unknown;
    const t = harness(async (ctx) => {
      await ctx.step(
        "slow",
        ({ signal }) =>
          new Promise<null>(() => {
            signal.addEventListener("abort", () => (reason = signal.reason));
          }),
        { timeoutMs: 5, retry: { maximumAttempts: 1 } },
      );
    });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/timed out after 5ms/);
    expect(reason).toBeInstanceOf(StepTimeoutError);
  });

  it("ends a cancelled step as cancelled, not timed out, even when its body ignores the signal", async () => {
    let calls = 0;
    let entered!: () => void;
    const inStep = new Promise<void>((r) => (entered = r));
    const t = harness(async (ctx) => {
      await ctx.step(
        "deaf",
        () => {
          calls++;
          entered();
          return new Promise<null>(() => {});
        },
        { timeoutMs: 60_000, retry: { maximumAttempts: 3 } },
      );
    });
    const running = t.run();
    await inStep;
    await t.cancel();
    expect((await running).status).toBe("cancelled");
    expect(calls).toBe(1);
  });

  it("ends a run cancelled while its last step settles as cancelled, not completed", async () => {
    const t = harness(async (ctx) => {
      await ctx.step("last", async () => {
        await t.cancel();
        return 1;
      });
    });
    expect((await t.run()).status).toBe("cancelled");
  });

  it("reports a completed run whose replay throws, rather than calling it completed", async () => {
    let executions = 0;
    const t = harness(async (ctx) => {
      await ctx.step("a", async () => 1);
      if (++executions > 1) throw new Error("replay went elsewhere");
    });
    expect((await t.run()).status).toBe("completed");
    await expect(t.restart()).rejects.toThrow("replay went elsewhere");
  });

  it("refuses a duplicate step name in one execution", async () => {
    const t = harness(async (ctx) => {
      await ctx.step("same", async () => 1);
      await ctx.step("same", async () => 2);
    });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(r.error).toContain(new DuplicateStepNameError("same").message.slice(0, 40));
  });
});

describe("ctx.effect", () => {
  it("runs the named app effect once as a recorded step, with the run, its input and the args", async () => {
    const seen: unknown[] = [];
    const t = harness(
      async (ctx) => {
        const r = await ctx.effect<{ posted: boolean }>("post-review:publish", "review:publish", { sha: "abc" });
        return { summary: `posted=${r.posted}` };
      },
      {
        vars: { owner: "o" },
        crashAfter: "post-review:publish",
        services: {
          effects: {
            "review:publish": async ({ runId, input, step, args, signal }) => {
              seen.push({ runId, owner: input.vars.owner, step, args, aborted: signal.aborted });
              return { posted: true };
            },
          },
        },
      },
    );
    await t.run();
    const r = await t.restart();
    expect(r.outcome).toMatchObject({ success: true, summary: "posted=true" });
    // The crash came after the step recorded: the replay reads the result back.
    expect(seen).toEqual([{ runId: t.runId, owner: "o", step: "post-review:publish", args: { sha: "abc" }, aborted: false }]);
    expect(t.executed()).toContain("post-review:publish");
  });

  it("an effect that is not wired fails the step loudly", async () => {
    const t = harness(async (ctx) => {
      await ctx.effect("x", "missing");
    });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(String(r.error)).toMatch(/effect "missing" \(step "x"\) is not wired/);
  });
});

describe("ctx.approval", () => {
  it("records the request, parks, and resumes with the decision", async () => {
    const t = harness(async (ctx) => {
      const d = await ctx.approval("post_architect", { summary: "Plan ready", message: "Decide: {{approvalId}}" });
      return { success: d.approved, summary: d.reason ?? "approved" };
    });
    const parked = await t.run();
    expect(parked).toMatchObject({ status: "parked", waitingOn: ["lastlight:approval:test-kernel-test:post_architect"] });
    expect(t.approvalRequests).toHaveLength(1);
    expect(t.approvalRequests[0].message?.("A1")).toBe("Decide: A1");
    expect((await t.restart()).status).toBe("parked");
    expect(t.approvalRequests).toHaveLength(1);
    expect((await t.reject("post_architect", "not this plan")).outcome).toEqual({
      success: false,
      summary: "not this plan",
    });
  });

  it("honours a decision recorded before the run parked", async () => {
    const t = harness(
      async (ctx) => {
        const d = await ctx.approval("g", { summary: "s" });
        return { summary: d.reply ?? "" };
      },
      {
        services: {
          approvals: {
            request: async () => ({ approvalId: "A" }),
            decision: async () => ({ approved: true, reply: "already decided" }),
          },
        },
      },
    );
    expect((await t.run()).outcome?.summary).toBe("already decided");
  });

  it("a gate that timed out stays timed out on replay, even if a decision row appears later", async () => {
    let late: { approved: boolean } | null = null;
    const t = harness(
      async (ctx) => {
        const d = await ctx.approval("g", { summary: "s", timeout: "1h" });
        await ctx.sleep("after", "1m");
        return { success: d.approved, summary: d.reason ?? "" };
      },
      {
        services: {
          approvals: { request: async () => ({ approvalId: "A" }), decision: async () => late },
        },
      },
    );
    await t.run();
    await t.elapse("2h");
    late = { approved: true };
    const done = await t.elapse("2m");
    expect(done.outcome).toEqual({ success: false, summary: "approval timed out" });
  });

  it("fails loudly when a gate is reached with no approvals service", async () => {
    const t = harness(async (ctx) => void (await ctx.approval("g", { summary: "s" })), {
      services: { approvals: undefined },
    });
    const r = await t.run();
    expect(r).toMatchObject({ status: "failed", error: expect.stringMatching(/no approvals service/) });
  });
});

describe("ctx.notify, ctx.sleep, ctx.admit", () => {
  it("notify renders and records once, never again on replay", async () => {
    const t = harness(
      async (ctx) => {
        await ctx.notify("start", "Working on #{{issueNumber}}");
        await ctx.sleep("wait", "10m");
      },
      { vars: { issueNumber: 7 } },
    );
    await t.run();
    await t.restart();
    expect((await t.elapse("10m")).status).toBe("completed");
    expect(t.notifications).toEqual(["Working on #7"]);
  });

  it("notify passes its checklist meta through to the service, once, and none when not given", async () => {
    const t = harness(
      async (ctx) => {
        await ctx.notify("plan:start", "Planning #{{issueNumber}}", undefined, { step: "plan", status: "running" });
        await ctx.notify("plan:done", "", undefined, { step: "plan", status: "done" });
        await ctx.notify("final", "{{result}}", { result: "{{not a template}}" }, { footer: true });
        await ctx.notify("plain", "hello");
        await ctx.sleep("wait", "10m");
      },
      { vars: { issueNumber: 7 } },
    );
    await t.run();
    await t.restart();
    expect((await t.elapse("10m")).status).toBe("completed");
    expect(t.notifyCalls).toEqual([
      { message: "Planning #7", meta: { step: "plan", status: "running" } },
      { message: "", meta: { step: "plan", status: "done" } },
      { message: "{{not a template}}", meta: { footer: true } },
      { message: "hello" },
    ]);
  });

  it("exposes the host's sandbox facts as ctx.host (the harness default: no docker)", async () => {
    const seen: string[] = [];
    const def = wf(async (ctx) => {
      seen.push(`${ctx.host?.sandbox}:${ctx.host?.qaImageAvailable()}`);
    });
    await workflowTest(def).run();
    await workflowTest(def, { services: { host: { sandbox: "docker", qaImageAvailable: () => true } } }).run();
    expect(seen).toEqual(["none:false", "docker:true"]);
  });

  it("refuses a checklist that declares a step key twice", () => {
    expect(() =>
      defineWorkflow({
        name: "dup-checklist",
        version: "1",
        options,
        policy: { gitAccess: "read", workspace: "per-run" },
        checklist: { steps: [{ key: "a", label: "A" }, { key: "a", label: "Again" }] },
        run: async () => ({ success: true, summary: "" }),
      }),
    ).toThrow(/checklist step "a" is declared twice/);
  });

  it("admit hands the slot back with notBefore and resumes on re-admission", async () => {
    const t = harness(async (ctx) => void (await ctx.admit("quota:1", { notBefore: "2026-01-01T01:00:00.000Z" })));
    expect((await t.run()).status).toBe("parked");
    expect(t.parks).toEqual([{ key: "quota:1", notBefore: "2026-01-01T01:00:00.000Z" }]);
    expect((await t.admit("quota:1")).status).toBe("completed");
  });
});

describe("ctx.parallel", () => {
  it("runs at most `max` at once and keeps result order", async () => {
    let inFlight = 0;
    let peak = 0;
    const t = harness(async (ctx) => {
      const out = await ctx.parallel([1, 2, 3, 4, 5], { max: 2 }, (n) =>
        ctx.step(`item:${n}`, async () => {
          peak = Math.max(peak, ++inFlight);
          await new Promise((r) => setTimeout(r, 2));
          inFlight--;
          return n * 10;
        }),
      );
      return { summary: out.join(",") };
    });
    expect((await t.run()).outcome?.summary).toBe("10,20,30,40,50");
    expect(peak).toBe(2);
  });

  it("settles every running lane before re-throwing, and starts no new item", async () => {
    const finished: string[] = [];
    const t = harness(async (ctx) => {
      await ctx.parallel(["fast-fail", "slow", "never"], { max: 2 }, (id) =>
        ctx.step(
          `lane:${id}`,
          async () => {
            if (id === "fast-fail") throw new Error("lane failed");
            await new Promise((r) => setTimeout(r, 10));
            finished.push(id);
            return id;
          },
          { retry: { maximumAttempts: 1 } },
        ),
      );
    });
    const r = await t.run();
    expect(r.status).toBe("failed");
    expect(finished).toEqual(["slow"]);
  });
});

describe("ctx.sandboxSession", () => {
  function recordingSessions() {
    const events: string[] = [];
    const port: SandboxSessionPort = {
      async open(req) {
        events.push(`open:${req.name}:${req.config.model ?? ""}`);
        return {
          hostAgentCwd: "/work/agent",
          runAgent: async (_p, config) => {
            events.push(`agent:${config.telemetry?.phaseName}`);
            return { success: true, output: "ok", turns: 1, durationMs: 0 };
          },
          runCommand: async (_s, config) => {
            events.push(`bash:${config.telemetry?.phaseName}`);
            return { success: true, output: "", turns: 0, durationMs: 0 };
          },
          close: async () => void events.push("close"),
        };
      },
    };
    return { events, port };
  }

  it("provisions one sandbox lazily for every step inside, and closes it when the block ends", async () => {
    const { events, port } = recordingSessions();
    const t = harness(
      async (ctx) => {
        await ctx.sandboxSession("sites", { model: "m1" }, async (s) => {
          await ctx.parallel(["a", "b"], { max: 2 }, (site) =>
            s.agent(`site:${site}`, { prompt: "p", appendPrompt: (env) => `cwd=${env.hostAgentCwd}` }),
          );
          await s.bash("sites:check", "true");
        });
        await ctx.approval("after", { summary: "s" });
      },
      { services: { sessions: port } },
    );
    await t.run();
    expect(events).toEqual(["open:sites:m1", "agent:site:a", "agent:site:b", "bash:sites:check", "close"]);
    // A replay whose session steps are all recorded provisions nothing.
    await t.restart();
    expect(events.filter((e) => e.startsWith("open"))).toHaveLength(1);
  });

  it("session.step runs TS against the workspace host-side, provisioning it; a replay returns the record", async () => {
    const { events, port } = recordingSessions();
    let reads = 0;
    let seen: unknown;
    const t = harness(
      async (ctx) => {
        await ctx.sandboxSession("sites", {}, async (s) => {
          seen = await s.step("sites:manifest", (env) => {
            reads++;
            return { cwd: env.hostAgentCwd ?? null, aborted: env.signal.aborted };
          });
        });
        await ctx.approval("after", { summary: "s" });
      },
      { services: { sessions: port } },
    );
    await t.run();
    expect(seen).toEqual({ cwd: "/work/agent", aborted: false });
    expect(events).toEqual(["open:sites:", "close"]);
    await t.restart();
    expect(reads).toBe(1);
    expect(seen).toEqual({ cwd: "/work/agent", aborted: false });
    expect(events.filter((e) => e.startsWith("open"))).toHaveLength(1);
  });

  it("closes the sandbox even when a step inside fails the run", async () => {
    const { events, port } = recordingSessions();
    const t = harness(
      async (ctx) => {
        await ctx.sandboxSession("box", {}, async (s) => {
          await s.agent("one", { prompt: "p" });
          await ctx.step("boom", async () => {
            throw new Error("boom");
          }, { retry: { maximumAttempts: 1 } });
        });
      },
      { services: { sessions: port } },
    );
    expect((await t.run()).status).toBe("failed");
    expect(events.at(-1)).toBe("close");
  });

  it("provisions again when a step is retried in place after a failed open", async () => {
    let opens = 0;
    const port: SandboxSessionPort = {
      async open() {
        if (++opens === 1) throw new Error("provisioning blip");
        return {
          runAgent: async () => ({ success: true, output: "ok", turns: 1, durationMs: 0 }),
          runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 0 }),
          close: async () => {},
        };
      },
    };
    const t = harness(
      async (ctx) => {
        await ctx.sandboxSession("box", {}, (s) => s.agent("one", { prompt: "p", retry: { maximumAttempts: 1 } }));
      },
      {
        services: {
          sessions: port,
          // An engine that retries a failed attempt in place, inside one
          // execution (the memory engine replays from the top instead, which
          // would open a fresh session and hide a cached rejection).
          middleware: [
            runMiddleware((name, fn, opts, next) =>
              next.run(name, (env) => fn(env).catch(() => fn(env)), opts),
            ),
          ],
        },
      },
    );
    expect((await t.run()).status).toBe("completed");
    expect(opens).toBe(2);
  });

  it("tears the sandbox down at once when the run is cancelled mid-turn", async () => {
    const events: string[] = [];
    let entered!: () => void;
    const inTurn = new Promise<void>((r) => (entered = r));
    const port: SandboxSessionPort = {
      async open() {
        return {
          runAgent: (_p, _c, opts) =>
            new Promise((_, reject) => {
              opts.signal?.addEventListener("abort", () => reject(opts.signal?.reason));
              entered();
            }),
          runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 0 }),
          close: async () => void events.push("close"),
        };
      },
    };
    const t = harness(
      async (ctx) => {
        await ctx.sandboxSession("box", {}, (s) => s.agent("long", { prompt: "p" }));
      },
      { services: { sessions: port } },
    );
    const running = t.run();
    await inTurn;
    await t.cancel();
    expect((await running).status).toBe("cancelled");
    expect(events).toEqual(["close"]);
  });
});

describe("the middleware chain", () => {
  it("runs core middleware inside the step on first execution only, outside it on every replay", async () => {
    const inside: string[] = [];
    const outside: string[] = [];
    const t = harness(
      async (ctx) => {
        await ctx.step("a", async () => "A");
        await ctx.approval("g", { summary: "s" });
      },
      {
        services: {
          middleware: [
            runMiddleware((name, fn, opts, next) => {
              outside.push(name);
              return next.run(
                name,
                async (env) => {
                  inside.push(`${opts.kind}:${name}:${opts.retry?.maximumAttempts}`);
                  return fn(env);
                },
                opts,
              );
            }),
          ],
        },
      },
    );
    await t.run();
    await t.restart();
    expect(inside).toEqual(["step:a:3", "gate:approval:g:request:3", "gate:approval:g:check:3"]);
    expect(outside.filter((n) => n === "a")).toHaveLength(2);
  });
});
