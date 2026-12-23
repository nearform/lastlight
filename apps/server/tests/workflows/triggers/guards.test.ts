/**
 * The built-in trigger guards (#435 Phase 6, slice 2c), one table per guard.
 * Each reproduces a router branch's policy: same decision, same skip reason or
 * reply text (`tests/engine/router-golden.test.ts` pins the router's side).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GuardVerdict, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { EventEnvelope } from "#src/connectors/types.js";
import { resetRuntimeConfigForTests, setRuntimeConfig, type LastLightConfig } from "#src/config/config.js";
import {
  autonomyStage,
  createEventFacts,
  defineGuard,
  dependencyPr,
  issueIsQuestion,
  issueIsWork,
  issueRunLimited,
  notDependencyPr,
  oneBuildPerIssue,
  oneBuildPerTicket,
  oneTriagePerTicket,
  slackBuildTarget,
  oneExplorationPerTicket,
  resetRunRateLimiterForTests,
  reporterRetriage,
  requestedFromBot,
  retryDependency,
  retryNonDependency,
  reviewRequestLabel,
  securityScanSummary,
  slackRepoOptional,
  slackRepoTarget,
  type Guard,
  type GuardDeps,
  type GuardInput,
} from "#src/workflows/triggers/index.js";

const REPO = "acme/app";

beforeEach(() => {
  setRuntimeConfig({
    managedRepos: [REPO],
    botName: "last-light",
    review: { requestLabel: "review-me" },
    autonomy: {
      repos: [REPO],
      stages: {
        build: { enter: "ready-for-agent", workflow: "" },
        design: { enter: "needs-design", workflow: "design" },
      },
      budget: {},
    },
  } as unknown as LastLightConfig);
});
afterEach(() => resetRuntimeConfigForTests());

function env(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    id: "e",
    source: "github",
    type: "comment.created",
    repo: REPO,
    sender: "maint",
    senderIsBot: false,
    body: "",
    raw: {},
    reply: async () => {},
    timestamp: new Date(0),
    ...overrides,
  };
}

interface Probe {
  event?: Partial<EventEnvelope>;
  workflow?: string;
  question?: boolean;
  addsInfo?: boolean;
  /** Guard names some enabled workflow declares. */
  matchers?: string[];
  classified?: GuardInput["classified"];
  command?: GuardInput["command"];
  surface?: GuardInput["surface"];
  deps?: GuardDeps;
}

const modelCalls: string[] = [];

function input(p: Probe = {}): GuardInput {
  const event = env(p.event);
  return {
    event,
    workflow: { name: p.workflow ?? "wf" } as WorkflowDefinition,
    classified: p.classified,
    command: p.command,
    ...(p.surface ? { surface: p.surface } : {}),
    deps: p.deps ?? {},
    facts: createEventFacts(event, {
      issueIntent: async () => {
        modelCalls.push("issueIntent");
        return p.question ?? false;
      },
      commentAddsInfo: async () => {
        modelCalls.push("addsInfo");
        return p.addsInfo ?? false;
      },
    }),
    catalog: { byIntent: () => undefined, hasMatcher: (name) => (p.matchers ?? []).includes(name) },
  };
}

type Row = [label: string, probe: Probe, verdict: GuardVerdict];

function table(guard: Guard, rows: Row[]): void {
  it.each(rows)("%s", async (_label, probe, verdict) => {
    expect(await guard.evaluate(input(probe))).toEqual(verdict);
  });
}

beforeEach(() => {
  modelCalls.length = 0;
  resetRunRateLimiterForTests();
});

describe("defineGuard", () => {
  it("names the guard and keeps its function", async () => {
    const g = defineGuard("always", () => ({ run: true }));
    expect(g.guardName).toBe("always");
    expect(await g.evaluate(input())).toEqual({ run: true });
    expect(Object.isFrozen(g)).toBe(true);
  });
  it("rejects a name that is not lowerCamelCase", () => {
    expect(() => defineGuard("Not-Camel", () => ({ run: true }))).toThrow(/invalid guard name/);
  });
  it("every built-in carries its own name", () => {
    const named: Record<string, Guard> = {
      issueIsQuestion, issueIsWork, autonomyStage, reviewRequestLabel, requestedFromBot, dependencyPr,
      notDependencyPr, retryDependency, retryNonDependency, reporterRetriage, securityScanSummary, slackRepoOptional,
      slackRepoTarget: slackRepoTarget({ noRepo: "skip" }),
    };
    for (const [name, g] of Object.entries(named)) expect(g.guardName).toBe(name);
  });
});

describe("event facts", () => {
  it("memoise each model call across guards", async () => {
    const i = input({ question: true, addsInfo: true });
    await Promise.all([i.facts.issueIsQuestion(), i.facts.issueIsQuestion(), i.facts.addsInfo(), i.facts.addsInfo()]);
    expect(modelCalls).toEqual(["issueIntent", "addsInfo"]);
  });
  it("hand the classifier the event's title, body and issue title", async () => {
    const seen: unknown[] = [];
    const facts = createEventFacts(env({ title: "T", body: "B" }), {
      issueIntent: async (...a) => (seen.push(a), false),
      commentAddsInfo: async (...a) => (seen.push(a), false),
    });
    await facts.issueIsQuestion();
    await facts.addsInfo();
    expect(seen).toEqual([["T", "B"], ["B", { issueTitle: "T" }]]);
  });
});

describe("issueIsQuestion", () => {
  table(issueIsQuestion, [
    ["a question runs", { question: true }, { run: true }],
    ["work skips", { question: false }, { run: false, reason: "the issue is work, not a question" }],
  ]);

  /** The verdict's `run`, absent for a reply verdict. */
  const ran = (v: GuardVerdict) => ("run" in v ? v.run : undefined);

  /** A run store answering `byRepo` for the repo and `byAuthor` for one author's runs. */
  const runs = (byRepo: number, byAuthor: number) => {
    const asked: unknown[][] = [];
    return {
      asked,
      deps: {
        db: { runs: { countRunsForRepoSince: async (...a: unknown[]) => (asked.push(a), a[3] === undefined ? byRepo : byAuthor) } },
      } as unknown as GuardDeps,
    };
  };
  const question = (deps: GuardDeps): Probe => ({ question: true, workflow: "answer", event: { type: "issue.opened", sender: "stranger" }, deps });

  it("caps question runs per author and per repo over the last hour, with the defaults 3 and 20", async () => {
    for (const [byRepo, byAuthor, run] of [
      [0, 0, true],
      [19, 2, true],
      [20, 0, false],
      [5, 3, false],
    ] as const) {
      resetRunRateLimiterForTests();
      const r = runs(byRepo, byAuthor);
      const verdict = await issueIsQuestion.evaluate(input(question(r.deps)));
      expect(ran(verdict), `${byRepo}/${byAuthor}`).toBe(run);
      if (!run) expect((verdict as { reason: string }).reason).toMatch(/^rate limited: /);
    }
    resetRunRateLimiterForTests();
    const r = runs(0, 0);
    await issueIsQuestion.evaluate(input(question(r.deps)));
    const hourAgo = Date.parse(r.asked[0]![2] as string);
    expect(Math.abs(Date.now() - 3_600_000 - hourAgo)).toBeLessThan(60_000);
    expect(r.asked.map((a) => [a[0], a[1], a[3]])).toEqual([
      ["answer", REPO, undefined],
      ["answer", REPO, undefined],
      ["answer", REPO, "stranger"],
      ["answer", REPO, "stranger"],
    ]);
  });

  it("a burst of questions read against one count admits only up to the cap", async () => {
    // Every count reads 0: none of the burst's runs has a row yet.
    const r = runs(0, 0);
    const verdicts = await Promise.all(Array.from({ length: 10 }, () => issueIsQuestion.evaluate(input(question(r.deps)))));
    expect(verdicts.filter((v) => ran(v)).length).toBe(3);
  });

  it("a failed count still limits a burst on the runs this process admitted", async () => {
    const deps = { db: { runs: { countRunsForRepoSince: async () => { throw new Error("db down"); } } } } as unknown as GuardDeps;
    const verdicts = await Promise.all(Array.from({ length: 6 }, () => issueIsQuestion.evaluate(input(question(deps)))));
    expect(verdicts.filter((v) => ran(v)).length).toBe(3);
  });

  it("reads the limits from answerLimits; 0 turns one off", async () => {
    setRuntimeConfig({ managedRepos: [REPO], answerLimits: { perAuthorPerHour: 0, perRepoPerHour: 1 } } as unknown as LastLightConfig);
    expect(ran(await issueIsQuestion.evaluate(input(question(runs(0, 99).deps))))).toBe(true);
    expect(ran(await issueIsQuestion.evaluate(input(question(runs(1, 0).deps))))).toBe(false);
  });

  it("reads the counts before the intent call, so an engaged limit costs no model call", async () => {
    const r = runs(99, 99);
    expect(ran(await issueIsQuestion.evaluate(input({ ...question(r.deps), question: false })))).toBe(false);
    expect(r.asked.length).toBeGreaterThan(0);
    expect(modelCalls).toEqual([]);
  });
});

describe("issueIsWork", () => {
  table(issueIsWork, [
    ["work runs", { question: false, matchers: ["issueIsQuestion"] }, { run: true }],
    ["a question skips", { question: true, matchers: ["issueIsQuestion"] }, { run: false, reason: "the issue is a question" }],
    ["no workflow takes questions: runs", { question: true }, { run: true }],
  ]);
  it("asks no model when no workflow takes questions", async () => {
    await issueIsWork.evaluate(input({ question: true }));
    expect(modelCalls).toEqual([]);
  });
  it("caps triage runs anyone can start, per author and per repo (triageLimits), in one burst", async () => {
    const deps = { db: { runs: { countRunsForRepoSince: async () => 0 } } } as unknown as GuardDeps;
    const work: Probe = { workflow: "issue-triage", event: { type: "issue.opened", sender: "stranger" }, deps };
    const verdicts = await Promise.all(Array.from({ length: 8 }, () => issueIsWork.evaluate(input(work))));
    expect(verdicts.filter((v) => "run" in v && v.run).length).toBe(5);
    // Reopens count against the same cap.
    expect(await issueRunLimited.evaluate(input({ ...work, event: { type: "issue.reopened", sender: "stranger" } }))).toMatchObject({ run: false });
    setRuntimeConfig({ managedRepos: [REPO], triageLimits: { perAuthorPerHour: 0, perRepoPerHour: 0 } } as unknown as LastLightConfig);
    expect(await issueRunLimited.evaluate(input(work))).toEqual({ run: true });
  });
});

describe("autonomyStage", () =>
  table(autonomyStage, [
    ["no label", { workflow: "build" }, { run: false, reason: "label (none) enters no autonomy stage" }],
    ["a label that enters no stage", { workflow: "build", event: { addedLabel: "agent-building" } }, { run: false, reason: "label agent-building enters no autonomy stage" }],
    ["a repo off the allow-list", { workflow: "build", event: { addedLabel: "ready-for-agent", repo: "acme/other" } }, { run: false, reason: "acme/other is not on the autonomy allow-list" }],
    ["no repo", { workflow: "build", event: { addedLabel: "ready-for-agent", repo: undefined } }, { run: false, reason: "this repo is not on the autonomy allow-list" }],
    ["the stage's default workflow (build) runs", { workflow: "build", event: { addedLabel: "ready-for-agent" } }, { run: true, context: { _stage: "build" } }],
    ["another workflow skips", { workflow: "design", event: { addedLabel: "ready-for-agent" } }, { run: false, reason: "stage build dispatches build" }],
    ["a stage naming its workflow runs that one", { workflow: "design", event: { addedLabel: "needs-design" } }, { run: true, context: { _stage: "design" } }],
    ["…and not build", { workflow: "build", event: { addedLabel: "needs-design" } }, { run: false, reason: "stage design dispatches design" }],
  ]));

describe("reviewRequestLabel", () => {
  const repoLabel: GuardDeps = { resolveRepoPolicy: async () => ({ review: { requestLabel: "repo-review" } }) };
  table(reviewRequestLabel, [
    ["the operator's label", { event: { addedLabel: "review-me" } }, { run: true }],
    ["the repo's label", { event: { addedLabel: "repo-review" }, deps: repoLabel }, { run: true }],
    ["the operator's label beside a repo's", { event: { addedLabel: "review-me" }, deps: repoLabel }, { run: true }],
    ["another label", { event: { addedLabel: "docs" }, deps: repoLabel }, { run: false, reason: "label docs does not request a review" }],
    ["no label", {}, { run: false, reason: "label (none) does not request a review" }],
    ["a failing repo layer: the operator's only", { event: { addedLabel: "review-me" }, deps: { resolveRepoPolicy: async () => { throw new Error("down"); } } }, { run: true }],
  ]);
  it("asks the repo layer for this workflow and PR", async () => {
    const asked: unknown[] = [];
    await reviewRequestLabel.evaluate(
      input({ workflow: "pr-review", event: { prNumber: 4, addedLabel: "x" }, deps: { resolveRepoPolicy: async (...a) => (asked.push(a), undefined) } }),
    );
    expect(asked).toEqual([["pr-review", { repo: REPO, prNumber: 4 }]]);
  });
});

describe("requestedFromBot", () =>
  table(requestedFromBot, [
    ["our login", { event: { requestedReviewer: "last-light[bot]" } }, { run: true }],
    ["our name", { event: { requestedReviewer: "last-light" } }, { run: true }],
    ["somebody else", { event: { requestedReviewer: "alice" } }, { run: false, reason: "review requested from alice, not us" }],
    ["nobody", {}, { run: false, reason: "review requested from (unknown), not us" }],
  ]));

describe("dependencyPr / notDependencyPr", () => {
  describe("dependencyPr", () =>
    table(dependencyPr, [
      ["a dependency PR", { event: { isDependencyPr: true } }, { run: true }],
      ["any other PR", { event: { isDependencyPr: false } }, { run: false, reason: "not a dependency-update PR" }],
    ]));
  describe("notDependencyPr", () =>
    table(notDependencyPr, [
      ["any other PR", { event: { isDependencyPr: false } }, { run: true }],
      ["a dependency PR", { event: { isDependencyPr: true }, matchers: ["dependencyPr"] }, { run: false, reason: "a dependency-update PR (its dependency workflow takes it)" }],
      ["a dependency PR nobody takes", { event: { isDependencyPr: true } }, { run: false, reason: "no workflow claims the dependabot-ci-fix intent" }],
    ]));
});

describe("retry guards", () => {
  const dep = { issueAuthor: "dependabot[bot]", title: "Bump x", sender: "maint" };
  const human = { issueAuthor: "alice", title: "Feature", sender: "maint" };
  const bare = { verb: "retry", rest: "" };
  const noted = { verb: "retry", rest: "  flaky test fixed \n" };
  describe("retryDependency", () =>
    table(retryDependency, [
      ["a dependency PR (by author)", { event: dep, command: bare }, { run: true, context: { _retry: { via: "comment", by: "maint" } } }],
      ["a dependency PR (author case-insensitive)", { event: { issueAuthor: "Renovate[bot]", title: "Update y" }, command: noted }, { run: true, context: { _retry: { via: "comment", by: "maint", note: "flaky test fixed" } } }],
      ["a human PR with a dependency title", { event: { issueAuthor: "bob", title: "chore(deps): bump y from 1 to 2" }, command: noted }, { run: false, reason: "not a dependency-update PR" }],
      ["a human PR", { event: human, command: bare }, { run: false, reason: "not a dependency-update PR" }],
    ]));
  describe("retryNonDependency", () =>
    table(retryNonDependency, [
      ["a human PR", { event: human, command: noted, matchers: ["retryDependency"] }, { run: true, context: { _retry: { via: "comment", by: "maint", note: "flaky test fixed" } } }],
      ["a dependency PR", { event: dep, command: bare, matchers: ["retryDependency"] }, { run: false, reason: "a dependency-update PR (its dependency workflow takes the retry)" }],
      ["a dependency PR nobody else takes", { event: dep, command: bare }, { run: true, context: { _retry: { via: "comment", by: "maint" } } }],
    ]));
});

describe("reporterRetriage", () => {
  const db = (buildStarted: boolean) =>
    ({ runs: { hasRunForTrigger: async () => buildStarted } }) as unknown as GuardDeps["db"];
  const issue = { issueNumber: 7, issueAuthor: "reporter", title: "T", authorAssociation: "NONE" };
  const retriage = (body: string): GuardVerdict => ({ run: true, context: { mode: "retriage", commentBody: body } });
  const skip: GuardVerdict = { run: false, reason: "not a reporter update before a build" };
  table(reporterRetriage, [
    ["needs-info answered by the author", { event: { ...issue, sender: "reporter", body: "logs", labels: ["needs-info"] }, deps: { db: db(false) } }, retriage("logs")],
    ["needs-info answered by a maintainer", { event: { ...issue, sender: "maint", authorAssociation: "MEMBER", body: "steps", labels: ["needs-info"] }, deps: { db: db(false) } }, retriage("steps")],
    ["needs-info, a stranger", { event: { ...issue, sender: "rando", body: "+1", labels: ["needs-info"] }, deps: { db: db(false) } }, skip],
    ["the author adds information", { event: { ...issue, sender: "reporter", body: "also linux" }, addsInfo: true, deps: { db: db(false) } }, retriage("also linux")],
    ["the author says thanks", { event: { ...issue, sender: "reporter", body: "thanks" }, addsInfo: false, deps: { db: db(false) } }, skip],
    ["a maintainer without needs-info", { event: { ...issue, sender: "maint", authorAssociation: "OWNER", body: "x" }, deps: { db: db(false) } }, skip],
    ["a build already started", { event: { ...issue, sender: "reporter", body: "x", labels: ["needs-info"] }, deps: { db: db(true) } }, skip],
    ["a mention", { event: { ...issue, sender: "reporter", body: "@last-light look", labels: ["needs-info"] }, deps: { db: db(false) } }, skip],
    ["on a PR", { event: { ...issue, prNumber: 7, sender: "reporter", body: "x", labels: ["needs-info"] }, deps: { db: db(false) } }, skip],
    ["no db", { event: { ...issue, sender: "reporter", body: "x", labels: ["needs-info"] } }, skip],
  ]);
  it("asks the model only for the author without needs-info", async () => {
    await reporterRetriage.evaluate(input({ event: { ...issue, sender: "reporter", body: "x", labels: ["needs-info"] }, deps: { db: db(false) } }));
    await reporterRetriage.evaluate(input({ event: { ...issue, sender: "rando", body: "x" }, deps: { db: db(false) } }));
    expect(modelCalls).toEqual([]);
    await reporterRetriage.evaluate(input({ event: { ...issue, sender: "reporter", body: "x" }, deps: { db: db(false) } }));
    expect(modelCalls).toEqual(["addsInfo"]);
  });
});

describe("an engaged run limit skips before any model call", () => {
  const full = (n: number) =>
    ({ runs: { countRunsForRepoSince: async () => n, hasRunForTrigger: async () => false } }) as unknown as GuardDeps["db"];
  const opened = { type: "issue.opened" as const, sender: "stranger" };

  it("issueIsQuestion: answerLimits reached, no intent call", async () => {
    const v = await issueIsQuestion.evaluate(input({ question: true, workflow: "answer", event: opened, deps: { db: full(20) } }));
    expect(v).toMatchObject({ run: false, reason: expect.stringMatching(/^rate limited: /) });
    expect(modelCalls).toEqual([]);
  });

  it("issueIsWork: triageLimits reached, no intent call", async () => {
    const v = await issueIsWork.evaluate(
      input({ question: false, workflow: "issue-triage", event: opened, matchers: ["issueIsQuestion"], deps: { db: full(30) } }),
    );
    expect(v).toMatchObject({ run: false, reason: expect.stringMatching(/^rate limited: /) });
    expect(modelCalls).toEqual([]);
  });

  it("reporterRetriage: the author's triageLimits reached, no adds-info call", async () => {
    const event = { issueNumber: 7, issueAuthor: "reporter", authorAssociation: "NONE", sender: "reporter", body: "more" };
    const v = await reporterRetriage.evaluate(input({ addsInfo: true, workflow: "issue-triage", event, deps: { db: full(30) } }));
    expect(v).toMatchObject({ run: false, reason: expect.stringMatching(/^rate limited: /) });
    expect(modelCalls).toEqual([]);
  });

  it("under the limit the classifier still decides, and the run is reserved after it", async () => {
    const db = full(0);
    const v = await issueIsQuestion.evaluate(input({ question: false, workflow: "answer", event: opened, deps: { db } }));
    expect(v).toEqual({ run: false, reason: "the issue is work, not a question" });
    expect(modelCalls).toEqual(["issueIntent"]);
    // A question that was not admitted reserved nothing: three questions still run.
    for (let i = 0; i < 3; i++) {
      expect(await issueIsQuestion.evaluate(input({ question: true, workflow: "answer", event: opened, deps: { db } }))).toEqual({ run: true });
    }
    expect(await issueIsQuestion.evaluate(input({ question: true, workflow: "answer", event: opened, deps: { db } }))).toMatchObject({ run: false });
  });
});

describe("a refused classification still spends the author's classifier budget", () => {
  const db = { runs: { countRunsForRepoSince: async () => 0, hasRunForTrigger: async () => false } } as unknown as GuardDeps["db"];

  it("reporterRetriage: comments the model reads as no new information stop reaching the model", async () => {
    const event = { type: "comment.created" as const, issueNumber: 7, issueAuthor: "reporter", authorAssociation: "NONE", sender: "reporter", body: "thanks" };
    // triageLimits.perAuthorPerHour is 5: twice that many classifier calls, then none.
    for (let i = 0; i < 10; i++) {
      expect(await reporterRetriage.evaluate(input({ addsInfo: false, workflow: "issue-triage", event, deps: { db } }))).toMatchObject({ run: false });
    }
    expect(modelCalls).toHaveLength(10);
    const v = await reporterRetriage.evaluate(input({ addsInfo: true, workflow: "issue-triage", event, deps: { db } }));
    expect(v).toMatchObject({ run: false, reason: expect.stringMatching(/^rate limited: .*classifier/) });
    expect(modelCalls).toHaveLength(10);
  });

  it("issueIsQuestion: issues the model reads as work stop reaching the model, per author and per repo", async () => {
    const opened = (sender: string) => ({ type: "issue.opened" as const, sender });
    // answerLimits.perAuthorPerHour is 3: six classifier calls for one author.
    for (let i = 0; i < 6; i++) await issueIsQuestion.evaluate(input({ question: false, workflow: "answer", event: opened("spammer"), deps: { db } }));
    expect(modelCalls).toHaveLength(6);
    expect(await issueIsQuestion.evaluate(input({ question: true, workflow: "answer", event: opened("spammer"), deps: { db } }))).toMatchObject({
      run: false,
      reason: expect.stringMatching(/^rate limited: /),
    });
    expect(modelCalls).toHaveLength(6);
    // Another author is still classified.
    await issueIsQuestion.evaluate(input({ question: false, workflow: "answer", event: opened("someone"), deps: { db } }));
    expect(modelCalls).toHaveLength(7);
  });
});

describe("securityScanSummary", () =>
  table(securityScanSummary, [
    ["the summary issue the bot opened", { event: { labels: ["security-scan"], issueAuthor: "last-light[bot]" } }, { run: true }],
    ["a security-scan issue someone else opened", { event: { labels: ["security-scan"], issueAuthor: "stranger" } }, { run: false, reason: "not a security-scan summary issue" }],
    ["a security-scan issue with no author", { event: { labels: ["security-scan"] } }, { run: false, reason: "not a security-scan summary issue" }],
    ["a broken-out sub-issue", { event: { labels: ["security", "high"], issueAuthor: "last-light[bot]" } }, { run: false, reason: "not a security-scan summary issue" }],
    ["no labels", {}, { run: false, reason: "not a security-scan summary issue" }],
  ]));

describe("slackRepoTarget", () => {
  const unmanaged = { reply: "❌ I'm not configured to work on `evil/x`.\nManaged repos: `acme/app`.\nAsk cliftonc to add it." };
  describe("{ noRepo: 'skip' }", () =>
    table(slackRepoTarget({ noRepo: "skip" }), [
      ["no repo: skip so chat answers", {}, { run: false, reason: "no repo named" }],
      ["an unmanaged repo", { classified: { repo: "evil/x" } }, unmanaged],
      ["a managed repo", { classified: { repo: REPO } }, { run: true }],
    ]));
  describe("{ missing }", () =>
    table(slackRepoTarget({ missing: "Which repo?" }), [
      ["no repo", {}, { reply: "Which repo?" }],
      ["an unmanaged repo", { classified: { repo: "evil/x", issueNumber: 1 } }, unmanaged],
      ["a managed repo, no issue", { classified: { repo: REPO } }, { run: true }],
    ]));
  describe("{ missing, requireIssue }", () =>
    table(slackRepoTarget({ missing: "Which issue?", requireIssue: (repo) => `Which issue in ${repo}?` }), [
      ["no repo", {}, { reply: "Which issue?" }],
      ["no issue", { classified: { repo: REPO } }, { reply: "Which issue in acme/app?" }],
      ["repo and issue", { classified: { repo: REPO, issueNumber: 3 } }, { run: true }],
    ]));
});

describe("slackRepoOptional", () =>
  table(slackRepoOptional, [
    ["no repo", {}, { run: true }],
    ["a managed repo", { classified: { repo: REPO } }, { run: true }],
    ["an unmanaged repo", { classified: { repo: "evil/x" } }, { reply: "❌ I'm not configured to work on `evil/x`.\nManaged repos: `acme/app`.\nAsk cliftonc to add it." }],
  ]));

describe("one active run per Jira ticket (#501)", () => {
  const jira = { site: "acme.atlassian.net", key: "KAN-7", url: "https://acme.atlassian.net/browse/KAN-7" } as EventEnvelope["jira"];
  const lookups: Array<[string[], string]> = [];
  const db = (active: unknown) =>
    ({
      runs: {
        activeForTrigger: async (names: string[], triggerId: string) => {
          lookups.push([names, triggerId]);
          return active;
        },
      },
    }) as unknown as GuardDeps["db"];

  it.each([
    ["oneExplorationPerTicket", oneExplorationPerTicket, "explore", "An exploration is already in progress on this ticket", "answer its latest question"],
    ["oneBuildPerTicket", oneBuildPerTicket, "build", "A build is already in progress on this ticket", "follow it"],
    ["oneTriagePerTicket", oneTriagePerTicket, "issue-triage", "I'm already triaging this ticket", "its result will be"],
  ] as const)("%s runs when no run of its workflow is live on the ticket, and replies with that run's thread when one is", async (name, guard, workflow, busy, ask) => {
    expect(guard.guardName).toBe(name);
    lookups.length = 0;
    expect(await guard.evaluate(input({ workflow, event: { source: "jira", jira }, deps: { db: db(null) } }))).toEqual({ run: true });
    expect(lookups).toEqual([[[workflow], "jira:acme.atlassian.net:KAN-7"]]);

    const live = { id: "run-1", context: { jira: { threadRootId: "10500" } } };
    const threaded = (await guard.evaluate(input({ workflow, event: { source: "jira", jira }, deps: { db: db(live) } }))) as { reply: string };
    expect(threaded.reply).toBe(`${busy}: ${ask} in [its thread](https://acme.atlassian.net/browse/KAN-7?focusedCommentId=10500). I can start another once it's done.`);

    // No thread yet (a run the label started, before its checklist posted): just that it's busy.
    const unthreaded = (await guard.evaluate(input({ workflow, event: { source: "jira", jira }, deps: { db: db({ id: "run-2", context: {} }) } }))) as { reply: string };
    expect(unthreaded.reply).toBe(`${busy}. I can start another once it's done.`);
  });

  it("lets anything off Jira through, and runs when it can't look", async () => {
    expect(await oneBuildPerTicket.evaluate(input({ workflow: "build", deps: { db: db({ id: "x" }) } }))).toEqual({ run: true });
    expect(await oneBuildPerTicket.evaluate(input({ workflow: "build", event: { source: "jira", jira } }))).toEqual({ run: true });
  });
});

describe("one build per GitHub issue (#633)", () => {
  const lookups: Array<[string[], string]> = [];
  const db = (active: unknown) =>
    ({
      runs: {
        activeForTrigger: async (names: string[], triggerId: string) => {
          lookups.push([names, triggerId]);
          return active;
        },
      },
    }) as unknown as GuardDeps["db"];
  const busyReply = (where: string) => ({ reply: `A build is already in progress ${where}. I can start another once it's done.` });

  it("runs when the issue has no build in progress, and points at it when it has one", async () => {
    lookups.length = 0;
    const event = { repo: REPO, issueNumber: 12 };
    expect(await oneBuildPerIssue.evaluate(input({ workflow: "build", surface: "issue", event, deps: { db: db(null) } }))).toEqual({ run: true });
    expect(lookups).toEqual([[["build"], "acme/app#12"]]);
    expect(await oneBuildPerIssue.evaluate(input({ workflow: "build", surface: "issue", event, deps: { db: db({ id: "run-1" }) } }))).toEqual(
      busyReply("on this issue: follow it above"),
    );
  });

  it("on Slack, checks the issue the request names, and the repo gate comes first", async () => {
    lookups.length = 0;
    const slack = { workflow: "build", surface: "slack" as const, event: { source: "slack" as const } };
    expect(
      await slackBuildTarget.evaluate(input({ ...slack, classified: { repo: REPO, issueNumber: 12 }, deps: { db: db({ id: "run-1" }) } })),
    ).toEqual(busyReply("on [acme/app#12](https://github.com/acme/app/issues/12): follow it there"));
    expect(lookups).toEqual([[["build"], "acme/app#12"]]);
    // No repo: skipped for chat; an unmanaged one: refused. Neither looks a run up.
    lookups.length = 0;
    expect(await slackBuildTarget.evaluate(input({ ...slack, deps: { db: db({ id: "x" }) } }))).toEqual({ run: false, reason: "no repo named" });
    expect(await slackBuildTarget.evaluate(input({ ...slack, classified: { repo: "evil/x", issueNumber: 1 }, deps: { db: db({ id: "x" }) } }))).toHaveProperty("reply");
    expect(lookups).toEqual([]);
  });

  it("lets through a request naming no issue, and runs when it can't look", async () => {
    expect(await slackBuildTarget.evaluate(input({ workflow: "build", surface: "slack", classified: { repo: REPO }, deps: { db: db({ id: "x" }) } }))).toEqual({ run: true });
    expect(await oneBuildPerIssue.evaluate(input({ workflow: "build", surface: "issue", event: { repo: REPO, issueNumber: 12 } }))).toEqual({ run: true });
  });
});
