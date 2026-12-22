import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { initInstallationDirectory, resetInstallationDirectoryForTests } from "#src/engine/github/installations.js";
import { createHmac } from "crypto";

// src/connectors/github-webhook.ts now logs webhook/installation events via
// the pino LoggerPort instead of console — mock the logger module so the
// suite's stderr stays free of real pino JSON (no assertions here depend on
// the logged content).
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

import { GitHubWebhookConnector } from "#src/connectors/github-webhook.js";
import {
  setRuntimeConfig,
  resetRuntimeConfigForTests,
  type LastLightConfig,
} from "#src/config/config.js";
import {
  getInstallationRepos,
  getManagedRepos,
  isManagedRepo,
  setInstallationRepos,
  setStoredRepoIdPins,
  resetInstallationReposForTests,
} from "#src/managed-repos.js";

const SECRET = "test-webhook-secret";
const BOT_LOGIN = "last-light[bot]";
const REPO = "acme/widgets";

function sign(body: string): string {
  return "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
}

function connector(): GitHubWebhookConnector {
  return new GitHubWebhookConnector({
    port: 0,
    webhookSecret: SECRET,
    botLogin: BOT_LOGIN,
  });
}

/** POST a signed `pull_request` webhook and return the parsed JSON response. */
async function postPullRequest(
  conn: GitHubWebhookConnector,
  opts: { action: string; authorLogin: string; senderLogin: string },
): Promise<{ status: number; json: any }> {
  const payload = {
    action: opts.action,
    repository: { full_name: REPO },
    sender: { login: opts.senderLogin, type: opts.senderLogin.endsWith("[bot]") ? "Bot" : "User" },
    pull_request: {
      number: 109,
      title: "Some change",
      body: "",
      labels: [],
      user: { login: opts.authorLogin },
    },
  };
  const body = JSON.stringify(payload);
  const res = await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": sign(body),
      "x-github-event": "pull_request",
      "x-github-delivery": "test-delivery",
      "content-type": "application/json",
    },
    body,
  });
  return { status: res.status, json: await res.json() };
}

describe("GitHubWebhookConnector — signature", () => {
  const deliver = (conn: GitHubWebhookConnector, body: string, signature: string) =>
    conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-hub-signature-256": signature,
        "x-github-event": "ping",
        "x-github-delivery": "sig-test",
        "content-type": "application/json",
      },
      body,
    });

  it("with an empty secret, rejects even a delivery signed with the empty key", async () => {
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: "", botLogin: BOT_LOGIN });
    const body = JSON.stringify({ zen: "hi" });
    const emptyKeySig = "sha256=" + createHmac("sha256", "").update(body).digest("hex");
    expect((await deliver(conn, body, emptyKeySig)).status).toBe(401);
  });

  it("rejects a signature made with another key", async () => {
    const body = JSON.stringify({ zen: "hi" });
    const wrong = "sha256=" + createHmac("sha256", "not-the-secret").update(body).digest("hex");
    expect((await deliver(connector(), body, wrong)).status).toBe(401);
  });
});

describe("GitHubWebhookConnector — self-review guard", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  it("drops a PR the bot itself authored (opened)", async () => {
    const { json } = await postPullRequest(connector(), {
      action: "opened",
      authorLogin: BOT_LOGIN,
      senderLogin: BOT_LOGIN,
    });
    expect(json.filtered).toBe(true);
    expect(json.reason).toBe("bot-authored PR (self-review)");
  });

  it("drops a bot-authored PR on synchronize too", async () => {
    const { json } = await postPullRequest(connector(), {
      action: "synchronize",
      authorLogin: BOT_LOGIN,
      senderLogin: BOT_LOGIN,
    });
    expect(json.filtered).toBe(true);
    expect(json.reason).toBe("bot-authored PR (self-review)");
  });

  it("accepts a bot fix-commit (synchronize) on a HUMAN-authored PR — the re-review case", async () => {
    // sender is the bot (it pushed the fix), but the PR author is a human:
    // this must still flow through so branch protection gets a check on the
    // new head SHA. The author-based guard must NOT fire here.
    const { status, json } = await postPullRequest(connector(), {
      action: "synchronize",
      authorLogin: "a-human",
      senderLogin: BOT_LOGIN,
    });
    expect(status).toBe(202);
    expect(json.accepted).toBe(true);
  });

  it("accepts a normal human-authored PR (opened)", async () => {
    const { status, json } = await postPullRequest(connector(), {
      action: "opened",
      authorLogin: "a-human",
      senderLogin: "a-human",
    });
    expect(status).toBe(202);
    expect(json.accepted).toBe(true);
  });
});

/** POST a signed check_run/check_suite event; capture any emitted envelope. */
async function postCheckEvent(
  conn: GitHubWebhookConnector,
  event: "check_run" | "check_suite",
  opts: { action: string; prNumber?: number },
): Promise<{ status: number; json: any; emitted: any | null }> {
  let emitted: any = null;
  conn.on("event", (e) => { emitted = e; });
  const prs = opts.prNumber ? [{ number: opts.prNumber, head: { ref: "feature" } }] : [];
  const payload = {
    action: opts.action,
    repository: { full_name: REPO },
    sender: { login: "a-human", type: "User" },
    [event]: { id: 1, head_sha: "abc123", pull_requests: prs },
  };
  const body = JSON.stringify(payload);
  const res = await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": sign(body),
      "x-github-event": event,
      "x-github-delivery": "test-delivery",
      "content-type": "application/json",
    },
    body,
  });
  const json = await res.json();
  // emission is scheduled via setImmediate — let it flush
  await new Promise((r) => setImmediate(r));
  return { status: res.status, json, emitted };
}

describe("GitHubWebhookConnector — re-run checks", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  it("maps check_run.rerequested to a pr.synchronize for the associated PR", async () => {
    const { status, emitted } = await postCheckEvent(connector(), "check_run", {
      action: "rerequested",
      prNumber: 42,
    });
    expect(status).toBe(202);
    expect(emitted).not.toBeNull();
    expect(emitted.type).toBe("pr.synchronize");
    expect(emitted.prNumber).toBe(42);
  });

  it("maps check_suite.rerequested to a pr.synchronize", async () => {
    const { emitted } = await postCheckEvent(connector(), "check_suite", {
      action: "rerequested",
      prNumber: 7,
    });
    expect(emitted?.type).toBe("pr.synchronize");
    expect(emitted?.prNumber).toBe(7);
  });

  it("ignores check_run.completed (only re-runs should trigger)", async () => {
    const { json, emitted } = await postCheckEvent(connector(), "check_run", {
      action: "completed",
      prNumber: 42,
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("ignores a rerequested check_run with no associated PR", async () => {
    const { json, emitted } = await postCheckEvent(connector(), "check_run", {
      action: "rerequested",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("resolves a FORK PR for the Re-run button, which is otherwise fork-blind", async () => {
    // The Re-run button on `last-light/review` is the documented manual
    // affordance for a stuck review — and it read the same empty
    // `pull_requests[]`, so on a fork PR it did nothing at all.
    const conn = new GitHubWebhookConnector({
      port: 0,
      webhookSecret: SECRET,
      botLogin: BOT_LOGIN,
      listOpenPrNumbersForHeadSha: async () => [282],
    });
    const { emitted } = await postCheckEvent(conn, "check_run", {
      action: "rerequested",
    });
    expect(emitted?.type).toBe("pr.synchronize");
    expect(emitted?.prNumber).toBe(282);
  });
});

/** POST a signed `check_suite` webhook (with conclusion + head_commit). */
async function postCheckSuiteCompleted(
  conn: GitHubWebhookConnector,
  opts: {
    conclusion: string;
    prNumber?: number;
    senderLogin?: string;
    commitMessage?: string;
    commitAuthor?: string;
    headBranch?: string;
    headSha?: string;
  },
): Promise<{ status: number; json: any; emitted: any | null }> {
  let emitted: any = null;
  conn.on("event", (e) => { emitted = e; });
  const senderLogin = opts.senderLogin ?? "github-actions[bot]";
  const payload = {
    action: "completed",
    repository: { full_name: REPO },
    sender: { login: senderLogin, type: senderLogin.endsWith("[bot]") ? "Bot" : "User" },
    check_suite: {
      id: 1,
      conclusion: opts.conclusion,
      head_branch: opts.headBranch,
      head_sha: opts.headSha ?? "deadbeefcafe",
      pull_requests: opts.prNumber ? [{ number: opts.prNumber, head: { ref: "dependabot/npm/lodash-4.17.21" } }] : [],
      head_commit: {
        message: opts.commitMessage ?? "Bump lodash from 4.17.20 to 4.17.21",
        author: { name: opts.commitAuthor ?? "dependabot[bot]" },
      },
    },
  };
  const body = JSON.stringify(payload);
  const res = await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": sign(body),
      "x-github-event": "check_suite",
      "x-github-delivery": "test-delivery",
      "content-type": "application/json",
    },
    body,
  });
  const json = await res.json();
  await new Promise((r) => setImmediate(r));
  return { status: res.status, json, emitted };
}

describe("GitHubWebhookConnector — failed checks", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  it("emits pr.checks_failed for a failing check_suite, even from a bot sender", async () => {
    const { status, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
      prNumber: 681,
    });
    expect(status).toBe(202);
    expect(emitted).not.toBeNull();
    expect(emitted.type).toBe("pr.checks_failed");
    expect(emitted.prNumber).toBe(681);
    // classifier signal comes from the head commit (the PR ref carries neither)
    expect(emitted.title).toBe("Bump lodash from 4.17.20 to 4.17.21");
    expect(emitted.issueAuthor).toBe("dependabot[bot]");
  });

  it("also emits for a timed_out conclusion", async () => {
    const { emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "timed_out",
      prNumber: 5,
    });
    expect(emitted?.type).toBe("pr.checks_failed");
  });

  it("ignores a successful check_suite from a non-dependency author", async () => {
    // A green PR authored by a human is not a dependency bump — no event fires
    // (we don't flood the router with every green PR).
    const { json, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "success",
      prNumber: 5,
      commitAuthor: "Ada Lovelace",
      commitMessage: "Add feature",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("ignores a failing check_suite on a non-dependency (human) PR", async () => {
    // Regression: a human's red PR must NOT reach the router — only a
    // Dependabot/Renovate bump does. The red path is gated by the same
    // deterministic commit-author / branch-prefix check as the green path;
    // without it the LLM classifier misfired human PRs onto dependabot-ci-fix.
    const { json, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
      prNumber: 207,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat(identity): user identity records + actor logging",
      headBranch: "lastlight/205-user-identity",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("emits pr.checks_failed on a human PR whose head commit WE pushed", async () => {
    // The CI feedback loop `pr-fix` has never had: it could push a fix and
    // never learn whether the build went green, because this event only ever
    // fired for dependency PRs. `git-auth.ts` stamps `user.name = botLogin` on
    // our commits and the check_suite payload carries the same field.
    const { emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
      prNumber: 207,
      commitAuthor: BOT_LOGIN,
      commitMessage: "fix(ci): pin vitest to 3.2.4",
      headBranch: "lastlight/205-user-identity",
    });
    expect(emitted?.type).toBe("pr.checks_failed");
    // ...and the router must send it to `pr-fix`, not the dependency workflow.
    expect(emitted.isDependencyPr).toBe(false);
  });

  it("carries isDependencyPr: true for a genuine bump", async () => {
    const { emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
      prNumber: 681,
    });
    expect(emitted.isDependencyPr).toBe(true);
  });

  it("still ignores a human PR the bot has never pushed to", async () => {
    const { json, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
      prNumber: 207,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("emits pr.checks_failed for a Renovate PR detected by head branch", async () => {
    // The commit author isn't the bot (squashed/proxied), but the branch is.
    const { emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
      prNumber: 42,
      commitAuthor: "Ada Lovelace",
      headBranch: "renovate/lodash-4.x",
    });
    expect(emitted?.type).toBe("pr.checks_failed");
    expect(emitted.prNumber).toBe(42);
  });

  it("ignores a failing check_suite with no associated PR (e.g. a fork)", async () => {
    const { json, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "failure",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });
});

describe("GitHubWebhookConnector — passed checks (dependency PRs)", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  it("emits pr.checks_passed for a green Dependabot PR (detected by commit author)", async () => {
    const { status, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "success",
      prNumber: 681,
      commitAuthor: "dependabot[bot]",
    });
    expect(status).toBe(202);
    expect(emitted).not.toBeNull();
    expect(emitted.type).toBe("pr.checks_passed");
    expect(emitted.prNumber).toBe(681);
    expect(emitted.title).toBe("Bump lodash from 4.17.20 to 4.17.21");
    expect(emitted.issueAuthor).toBe("dependabot[bot]");
  });

  it("emits pr.checks_passed for a green Renovate PR (detected by head branch)", async () => {
    const { emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "success",
      prNumber: 42,
      commitAuthor: "Ada Lovelace", // author isn't the bot; branch is the signal
      headBranch: "renovate/lodash-4.x",
    });
    expect(emitted?.type).toBe("pr.checks_passed");
    expect(emitted.prNumber).toBe(42);
  });

  it("ignores a green dependency check_suite with no associated PR", async () => {
    const { json, emitted } = await postCheckSuiteCompleted(connector(), {
      conclusion: "success",
      commitAuthor: "dependabot[bot]",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });
});

describe("GitHubWebhookConnector — settle-aware emit gate", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  /** A connector whose aggregate check-conclusion lookup is stubbed. */
  function connectorWithChecks(
    conclusion: "passing" | "failing" | "pending" | "none",
    trigger: "eager" | "after-checks" | "on-request" = "eager",
    /**
     * The fork-PR fallback. Wired only when a test opts in, so every existing
     * case still proves the payload-only path on its own.
     */
    forkLookup?: { prs: number[]; calls: Array<[string, string, string]> },
  ): { conn: GitHubWebhookConnector; calls: Array<[string, string, string]> } {
    const calls: Array<[string, string, string]> = [];
    const conn = new GitHubWebhookConnector({
      port: 0,
      webhookSecret: SECRET,
      botLogin: BOT_LOGIN,
      getChecksConclusion: async (owner, repo, ref) => {
        calls.push([owner, repo, ref]);
        return conclusion;
      },
      ...(forkLookup
        ? {
            listOpenPrNumbersForHeadSha: async (owner: string, repo: string, sha: string) => {
              forkLookup.calls.push([owner, repo, sha]);
              return forkLookup.prs;
            },
          }
        : {}),
      reviewTrigger: () => trigger,
    });
    return { conn, calls };
  }

  it("emits pr.checks_passed ONLY when the whole SHA has settled green", async () => {
    const { conn, calls } = connectorWithChecks("passing");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 190,
      commitAuthor: "dependabot[bot]",
      headSha: "abc1234def",
    });
    expect(emitted?.type).toBe("pr.checks_passed");
    expect(emitted.headSha).toBe("abc1234def");
    // queried the aggregate state for the head SHA
    expect(calls).toEqual([["acme", "widgets", "abc1234def"]]);
  });

  it("drops a green suite while sibling suites are still pending", async () => {
    // A repo with several check-reporting apps: this suite is green but the
    // aggregate is still 'pending' — no event, so we don't assess mid-flight.
    // Only the LAST suite to settle flips it to 'passing' → exactly one event.
    const { conn } = connectorWithChecks("pending");
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 190,
      commitAuthor: "dependabot[bot]",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("emits pr.checks_failed ONLY when the SHA has settled red", async () => {
    const { conn } = connectorWithChecks("failing");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "failure",
      prNumber: 7,
      headSha: "feed0000",
    });
    expect(emitted?.type).toBe("pr.checks_failed");
    expect(emitted.headSha).toBe("feed0000");
  });

  it("drops a red suite while the aggregate is still pending", async () => {
    const { conn } = connectorWithChecks("pending");
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "failure",
      prNumber: 7,
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("applies the settle gate to a bot-authored head too", async () => {
    // The broadened emit (§3.4) does NOT get a free pass on settling: a repo
    // with several check-reporting apps must still fire once per SHA, not once
    // per suite, when the head commit is ours.
    const { conn, calls } = connectorWithChecks("pending");
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "failure",
      prNumber: 207,
      commitAuthor: BOT_LOGIN,
      headBranch: "lastlight/205-user-identity",
      headSha: "cafe1234",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
    expect(calls).toEqual([["acme", "widgets", "cafe1234"]]);
  });

  it("does not broaden past dependency PRs unless review.trigger is after-checks", async () => {
    // Emitting is what costs event volume, so the broadening is gated on the
    // operator's mode actually having a consumer for the settle event.
    const { conn, calls } = connectorWithChecks("passing", "eager");
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
    expect(calls).toEqual([]);
  });

  it("emits pr.checks_settled for a settled-GREEN non-dependency PR under after-checks", async () => {
    const { conn } = connectorWithChecks("passing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
      headSha: "beef0001",
    });
    expect(emitted?.type).toBe("pr.checks_settled");
    expect(emitted.headSha).toBe("beef0001");
  });

  it("emits pr.checks_settled when a GREEN suite settles a red aggregate", async () => {
    // nearform/skillspro#1646. Which suite finishes last is an accident of
    // scheduling, not a fact about the PR: here one job failed and a SIBLING
    // suite completed green afterwards, so the aggregate is `failing` but the
    // delivery that observes it is a success. Requiring `passing` on this
    // branch dropped it — and the failing suite, which the red branch would
    // have taken, had completed while the sibling was still running and read
    // `pending`. Nothing emitted, and the `queued` review check never concluded.
    const { conn } = connectorWithChecks("failing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
      headSha: "beef0002",
    });
    expect(emitted?.type).toBe("pr.checks_settled");
    expect(emitted.headSha).toBe("beef0002");
  });

  it("emits pr.checks_settled for a settled-RED human PR too — either colour", async () => {
    // 09 locked decision 14: the `passing` variant was deleted. A red result is
    // useful review input, and a PR we gave up on never goes green.
    const { conn } = connectorWithChecks("failing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "failure",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
    });
    expect(emitted?.type).toBe("pr.checks_settled");
  });

  // ── Fork PRs ────────────────────────────────────────────────────────────
  //
  // GitHub fills `check_suite.pull_requests[]` only when the head branch lives
  // on the BASE repo. A PR opened from a fork carries an empty array, so every
  // check-driven route keyed on it dropped the delivery outright.
  //
  // That was invisible until `review.trigger: after-checks` became the packaged
  // default: under `eager` the review fired from `pr.opened` (a `pull_request`
  // event, which always carries the PR) and forks never touched the check path.
  // Afterwards a fork PR defers on `pr.opened`, posts its `queued` placeholder,
  // and no settle event can ever conclude it — nearform/lastlight#282.

  it("resolves a FORK PR from the head SHA when pull_requests[] is empty", async () => {
    const fork = { prs: [282], calls: [] as Array<[string, string, string]> };
    const { conn } = connectorWithChecks("passing", "after-checks", fork);
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      // no prNumber -> the payload carries `pull_requests: []`, as a fork does
      commitAuthor: "Robin",
      commitMessage: "feat(cron): make sandbox-sweep observable",
      headBranch: "feat/cron-sweep-observability",
      headSha: "969b6986",
    });
    expect(emitted?.type).toBe("pr.checks_settled");
    expect(emitted.prNumber).toBe(282);
    expect(emitted.headSha).toBe("969b6986");
    expect(fork.calls).toEqual([["acme", "widgets", "969b6986"]]);
  });

  it("prefers the payload's own PR — a same-repo PR costs no extra call", async () => {
    const fork = { prs: [999], calls: [] as Array<[string, string, string]> };
    const { conn } = connectorWithChecks("passing", "after-checks", fork);
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
    });
    expect(emitted?.prNumber).toBe(7);
    expect(fork.calls).toEqual([]);
  });

  it("does not pay for the lookup when nobody consumes the delivery", async () => {
    // A human fork PR under `eager`: no fix route claims it and no settle
    // consumer exists, so the delivery must cost nothing at all.
    const fork = { prs: [282], calls: [] as Array<[string, string, string]> };
    const { conn, calls } = connectorWithChecks("passing", "eager", fork);
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      commitAuthor: "Robin",
      commitMessage: "feat: something",
      headBranch: "feat/whatever",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
    expect(fork.calls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("drops the delivery when the SHA heads no open PR", async () => {
    // A push to a branch with no PR still produces check suites. Resolving
    // nothing must stay a silent no-op, exactly as an empty array always was.
    const fork = { prs: [], calls: [] as Array<[string, string, string]> };
    const { conn } = connectorWithChecks("passing", "after-checks", fork);
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      commitAuthor: "Robin",
      commitMessage: "chore: direct push",
      headBranch: "some-branch",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("survives a failed lookup without dropping louder than before", async () => {
    const conn = new GitHubWebhookConnector({
      port: 0,
      webhookSecret: SECRET,
      botLogin: BOT_LOGIN,
      getChecksConclusion: async () => "passing" as const,
      listOpenPrNumbersForHeadSha: async () => {
        throw new Error("502 from GitHub");
      },
      reviewTrigger: () => "after-checks" as const,
    });
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      commitAuthor: "Robin",
      commitMessage: "feat: something",
      headBranch: "feat/whatever",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("routes a red aggregate to the FIX path even when the last suite was green", async () => {
    // The aggregate decides, so the fix family's claim can't be lost to the
    // order CI settled in: this dependency PR is red, and a sibling suite
    // finishing green afterwards must not demote it to a review. Before the
    // arms were merged this emitted nothing at all.
    const { conn } = connectorWithChecks("failing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 190,
      commitAuthor: "dependabot[bot]",
    });
    expect(emitted?.type).toBe("pr.checks_failed");
  });

  it("does the same for a head WE pushed — the fix loop's CI feedback", async () => {
    const { conn } = connectorWithChecks("failing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 207,
      commitAuthor: BOT_LOGIN,
      commitMessage: "fix: address review",
      headBranch: "lastlight/205-user-identity",
    });
    expect(emitted?.type).toBe("pr.checks_failed");
    expect(emitted.isDependencyPr).toBe(false);
  });

  it("FIX OUTRANKS REVIEW — a red dependency PR stays pr.checks_failed under after-checks", async () => {
    // One envelope per delivery is all `normalize()` can return, so the
    // precedence is the shape of the pipeline, not a policy bolted on later.
    const { conn } = connectorWithChecks("failing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "failure",
      prNumber: 190,
      commitAuthor: "dependabot[bot]",
    });
    expect(emitted?.type).toBe("pr.checks_failed");
  });

  it("a green dependency PR still routes to the MERGE path, not a review", async () => {
    const { conn } = connectorWithChecks("passing", "after-checks");
    const { emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 190,
      commitAuthor: "dependabot[bot]",
    });
    expect(emitted?.type).toBe("pr.checks_passed");
  });

  it("still drops a settle whose aggregate has not settled", async () => {
    const { conn } = connectorWithChecks("pending", "after-checks");
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "success",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("skips the settle lookup entirely for a non-dependency red PR", async () => {
    // The dependency gate short-circuits before the network call, so a human's
    // red PR costs no getChecksConclusion round-trip.
    const { conn, calls } = connectorWithChecks("failing");
    const { json, emitted } = await postCheckSuiteCompleted(conn, {
      conclusion: "failure",
      prNumber: 7,
      commitAuthor: "Ada Lovelace",
      commitMessage: "feat: something human",
      headBranch: "feature/whatever",
    });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
    expect(calls).toEqual([]);
  });
});

/** POST a signed `issue_comment` webhook; capture any emitted envelope. */
async function postIssueComment(
  conn: GitHubWebhookConnector,
  opts: { issueAuthor: string; commenter: string; labels?: string[] },
): Promise<{ emitted: any | null }> {
  let emitted: any = null;
  conn.on("event", (e) => { emitted = e; });
  const payload = {
    action: "created",
    repository: { full_name: REPO },
    sender: { login: opts.commenter, type: "User" },
    issue: {
      number: 14,
      title: "Make sure todos have a target date",
      body: "original report",
      labels: (opts.labels || []).map((name) => ({ name })),
      user: { login: opts.issueAuthor },
    },
    comment: { body: "here are the repro steps", author_association: "NONE" },
  };
  const body = JSON.stringify(payload);
  await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": sign(body),
      "x-github-event": "issue_comment",
      "x-github-delivery": "test-delivery",
      "content-type": "application/json",
    },
    body,
  });
  await new Promise((r) => setImmediate(r));
  return { emitted };
}

/** POST a signed installation-family webhook (no `payload.repository`). */
async function postInstallationEvent(
  conn: GitHubWebhookConnector,
  event: "installation" | "installation_repositories" | "installation_target" | "repository",
  payload: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  const body = JSON.stringify(payload);
  const res = await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": sign(body),
      "x-github-event": event,
      "x-github-delivery": "test-delivery",
      "content-type": "application/json",
    },
    body,
  });
  return { status: res.status, json: await res.json() };
}

describe("GitHubWebhookConnector — installation repo sync", () => {
  beforeEach(() => {
    // Empty configured list → the effective list falls back to the installation cache.
    setRuntimeConfig({ managedRepos: [] } as unknown as LastLightConfig);
    resetInstallationReposForTests();
  });
  afterEach(() => {
    resetRuntimeConfigForTests();
    resetInstallationReposForTests();
  });

  it("seeds the cache from an `installation` created event", async () => {
    const { status, json } = await postInstallationEvent(connector(), "installation", {
      action: "created",
      installation: { id: 1 },
      repositories: [{ full_name: "acme/one" }, { full_name: "acme/two" }],
    });
    expect(status).toBe(200);
    expect(json).toMatchObject({ accepted: true, kind: "installation-sync" });
    expect(getInstallationRepos().sort()).toEqual(["acme/one", "acme/two"]);
    expect(isManagedRepo("acme/one")).toBe(true);
    expect(getManagedRepos()).toContain("acme/two");
  });

  it("renames an installation's repos when its account is renamed (installation_target)", async () => {
    setInstallationRepos("1", [{ name: "oldco/one", id: 11 }, { name: "oldco/two", id: 12 }]);
    const { json } = await postInstallationEvent(connector(), "installation_target", {
      action: "renamed",
      installation: { id: 1 },
      account: { login: "newco", type: "Organization" },
      changes: { login: { from: "oldco" } },
      target_type: "Organization",
    });
    expect(json).toMatchObject({ accepted: true, kind: "installation-sync" });
    expect(getInstallationRepos().sort()).toEqual(["newco/one", "newco/two"]);
    expect(isManagedRepo("oldco/one")).toBe(false);
  });

  it("learns an installation's account only from `installation.account`, never from a repository's owner", async () => {
    const dir = initInstallationDirectory({ appId: "1", privateKeyPath: "/nonexistent.pem" });
    try {
      dir.note("oldco", 1, "Organization");
      // A delivery under installation 1 about a repository now owned by another account.
      await postInstallationEvent(connector(), "repository", {
        action: "transferred",
        installation: { id: 1 },
        repository: { id: 11, full_name: "newowner/one", name: "one", owner: { login: "newowner", type: "User" } },
      });
      expect(dir.list().map((i) => i.account)).toEqual(["oldco"]);
      // The installation's own account, as an installation event names it, still re-keys.
      await postInstallationEvent(connector(), "installation", {
        action: "new_permissions_accepted",
        installation: { id: 1, account: { login: "renamedco", type: "Organization" } },
      });
      expect(dir.list().map((i) => i.account)).toEqual(["renamedco"]);
    } finally {
      resetInstallationDirectoryForTests();
    }
  });

  it("reports each delivery's sender login and numeric id to the onSender hook, even on a filtered delivery", async () => {
    const seen: Array<[string, number]> = [];
    const conn = new GitHubWebhookConnector({
      port: 0,
      webhookSecret: SECRET,
      botLogin: BOT_LOGIN,
      onSender: (login, id) => { seen.push([login, id]); },
    });
    await postInstallationEvent(conn, "repository", {
      action: "edited",
      installation: { id: 1 },
      repository: { id: 11, full_name: "acme/one", name: "one", owner: { login: "acme" } },
      sender: { login: "someone", id: 77, type: "User" },
    });
    await postInstallationEvent(conn, "repository", {
      action: "edited",
      installation: { id: 1 },
      repository: { id: 11, full_name: "acme/one", name: "one", owner: { login: "acme" } },
      sender: { login: "noid" },
    });
    expect(seen).toEqual([["someone", 77]]);
  });

  it("renames and drops a repo on repository renamed / deleted events", async () => {
    setInstallationRepos("1", [{ name: "acme/one", id: 11 }, { name: "acme/two", id: 12 }]);
    await postInstallationEvent(connector(), "repository", {
      action: "renamed",
      installation: { id: 1 },
      repository: { id: 11, full_name: "acme/uno", name: "uno", owner: { login: "acme" } },
      changes: { repository: { name: { from: "one" } } },
    });
    expect(getInstallationRepos().sort()).toEqual(["acme/two", "acme/uno"]);
    await postInstallationEvent(connector(), "repository", {
      action: "deleted",
      installation: { id: 1 },
      repository: { id: 12, full_name: "acme/two", name: "two", owner: { login: "acme" } },
    });
    expect(getInstallationRepos()).toEqual(["acme/uno"]);
  });

  it("drops a delivery for an approved name whose repository id is not the one approved", async () => {
    setRuntimeConfig({ managedRepos: ["acme/one"], requireRepoApproval: true } as unknown as LastLightConfig);
    setInstallationRepos("1", [{ name: "acme/one", id: 11 }]);
    setStoredRepoIdPins({ "acme/one": 11 });
    const deliver = async (id: number) => {
      const body = JSON.stringify({
        action: "opened",
        installation: { id: 1 },
        repository: { id, full_name: "acme/one", owner: { login: "acme" } },
        sender: { login: "someone", type: "User" },
        issue: { number: 1, title: "t", body: "b", user: { login: "someone" }, labels: [] },
      });
      const res = await connector().honoApp.request("/webhooks/github", {
        method: "POST",
        headers: { "x-hub-signature-256": sign(body), "x-github-event": "issues", "x-github-delivery": `d-${id}`, "content-type": "application/json" },
        body,
      });
      return (await res.json()) as { filtered?: boolean; reason?: string };
    };
    expect((await deliver(99)).reason).toMatch(/not managed/);
    expect((await deliver(11)).reason ?? "").not.toMatch(/not managed/);
  });

  it("adds and removes repos on installation_repositories events", async () => {
    setInstallationRepos("1", ["acme/one"]);
    await postInstallationEvent(connector(), "installation_repositories", {
      action: "added",
      installation: { id: 1 },
      repositories_added: [{ full_name: "acme/two" }, { full_name: "acme/three" }],
    });
    expect(getInstallationRepos().sort()).toEqual(["acme/one", "acme/three", "acme/two"]);

    await postInstallationEvent(connector(), "installation_repositories", {
      action: "removed",
      installation: { id: 1 },
      repositories_removed: [{ full_name: "acme/one" }],
    });
    expect(getInstallationRepos().sort()).toEqual(["acme/three", "acme/two"]);
    expect(isManagedRepo("acme/one")).toBe(false);
  });

  it("clears the cache when the app is uninstalled", async () => {
    setInstallationRepos("1", ["acme/one", "acme/two"]);
    await postInstallationEvent(connector(), "installation", {
      action: "deleted",
      installation: { id: 1 },
    });
    expect(getInstallationRepos()).toEqual([]);
  });

  it("processes installation events even when the action is in IGNORED_ACTIONS (deleted)", async () => {
    // `deleted` is an ignored action for repo events, but installation/deleted
    // must still be handled — it's intercepted before the IGNORED_ACTIONS filter.
    setInstallationRepos("1", ["acme/one"]);
    const { json } = await postInstallationEvent(connector(), "installation", {
      action: "deleted",
      installation: { id: 1 },
    });
    expect(json.kind).toBe("installation-sync");
    expect(getInstallationRepos()).toEqual([]);
  });

  // The App may be installed on several accounts, and these events are
  // per-account. Applied to one global set — what this used to do — a second
  // org's `created` reset the list to just that org and its `deleted` cleared
  // everything, silently unmanaging every repo of the first.
  it("a `created` for a second account leaves the first account's repos alone", async () => {
    setInstallationRepos("1", ["acme/one"]);
    await postInstallationEvent(connector(), "installation", {
      action: "created",
      installation: { id: 2, account: { login: "other" } },
      repositories: [{ full_name: "other/one" }],
    });
    expect(getInstallationRepos().sort()).toEqual(["acme/one", "other/one"]);
  });

  it("a `deleted` removes only its own account's repos", async () => {
    setInstallationRepos("1", ["acme/one"]);
    setInstallationRepos("2", ["other/one"]);

    await postInstallationEvent(connector(), "installation", {
      action: "deleted",
      installation: { id: 2, account: { login: "other" } },
    });

    expect(getInstallationRepos()).toEqual(["acme/one"]);
  });

  // A suspended installation still exists and keeps its id, but every token
  // mint against it 403s — so its repos must stop being managed exactly as if
  // it were uninstalled, and come back when it is restored.
  it("stops managing an account's repos when its installation is suspended", async () => {
    setInstallationRepos("1", ["acme/one"]);
    setInstallationRepos("2", ["other/one"]);

    await postInstallationEvent(connector(), "installation", {
      action: "suspend",
      installation: { id: 2, account: { login: "other" } },
    });

    expect(getInstallationRepos()).toEqual(["acme/one"]);
    expect(isManagedRepo("other/one")).toBe(false);
  });

  it("restores them on unsuspend", async () => {
    setInstallationRepos("1", ["acme/one"]);
    await postInstallationEvent(connector(), "installation", {
      action: "suspend",
      installation: { id: 2, account: { login: "other" } },
    });

    await postInstallationEvent(connector(), "installation", {
      action: "unsuspend",
      installation: { id: 2, account: { login: "other" } },
      repositories: [{ full_name: "other/one" }],
    });

    expect(getInstallationRepos().sort()).toEqual(["acme/one", "other/one"]);
  });

  it("ignores an installation event carrying no installation id", async () => {
    setInstallationRepos("1", ["acme/one"]);
    await postInstallationEvent(connector(), "installation", { action: "deleted" });
    expect(getInstallationRepos()).toEqual(["acme/one"]);
  });
});

describe("GitHubWebhookConnector — issue_comment normalization", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  it("sets issueAuthor to the issue's original author, distinct from the commenter", async () => {
    const { emitted } = await postIssueComment(connector(), {
      issueAuthor: "reporter",
      commenter: "someone-else",
      labels: ["enhancement", "needs-info"],
    });
    expect(emitted).not.toBeNull();
    expect(emitted.type).toBe("comment.created");
    expect(emitted.issueAuthor).toBe("reporter");
    expect(emitted.sender).toBe("someone-else");
    expect(emitted.labels).toContain("needs-info");
  });

  it("posts envelope.reply as a comment on the issue through replyFn (#534)", async () => {
    const replyFn = vi.fn(async () => {});
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: BOT_LOGIN, replyFn });
    const { emitted } = await postIssueComment(conn, { issueAuthor: "reporter", commenter: "someone-else" });

    await emitted.reply("Thanks for the mention!");

    expect(replyFn).toHaveBeenCalledWith("acme", "widgets", 14, "Thanks for the mention!");
  });
});

/**
 * Phase 7's new PR-review signals. `normalize()` is the first of the four
 * places `review.trigger` used to be enforceable, and the only one that decides
 * whether a GitHub action becomes an event AT ALL — before this, `labeled`,
 * `review_requested` and `ready_for_review` all produced nothing and the
 * delivery was answered `{ filtered: true, reason: "unmapped event" }`.
 */
describe("GitHubWebhookConnector — review-request signals", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  async function postPr(
    conn: GitHubWebhookConnector,
    payloadOver: Record<string, unknown>,
  ): Promise<{ json: any; emitted: any | null }> {
    let emitted: any = null;
    conn.on("event", (e) => { emitted = e; });
    const payload = {
      repository: { full_name: REPO },
      sender: { login: "maintainer", type: "User" },
      pull_request: {
        number: 42,
        title: "Add X",
        body: "",
        labels: [{ name: "enhancement" }],
        draft: false,
        user: { login: "alice" },
      },
      ...payloadOver,
    };
    const body = JSON.stringify(payload);
    const res = await conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sign(body),
        "x-github-event": "pull_request",
        "x-github-delivery": "d",
        "content-type": "application/json",
      },
      body,
    });
    const json = await res.json();
    await new Promise((r) => setImmediate(r));
    return { json, emitted };
  }

  it("maps ready_for_review to pr.opened SEMANTICS — the event that un-defers a draft", async () => {
    // With `review.skipDraft: true` and nothing else, a PR opened as a draft and
    // later marked ready would get no webhook-driven review at all.
    const { emitted } = await postPr(connector(), { action: "ready_for_review" });
    expect(emitted?.type).toBe("pr.opened");
    expect(emitted.prNumber).toBe(42);
  });

  it("maps labeled to pr.labeled, carrying the label that was just added", async () => {
    const { emitted } = await postPr(connector(), {
      action: "labeled",
      label: { name: "lastlight:review" },
    });
    expect(emitted?.type).toBe("pr.labeled");
    expect(emitted.addedLabel).toBe("lastlight:review");
  });

  it("maps review_requested to pr.review_requested, carrying the reviewer", async () => {
    const { emitted } = await postPr(connector(), {
      action: "review_requested",
      requested_reviewer: { login: "last-light[bot]" },
    });
    expect(emitted?.type).toBe("pr.review_requested");
    expect(emitted.requestedReviewer).toBe("last-light[bot]");
  });

  it("carries a TEAM request too — the router decides it isn't ours", async () => {
    const { emitted } = await postPr(connector(), {
      action: "review_requested",
      requested_team: { slug: "reviewers" },
    });
    expect(emitted?.requestedReviewer).toBe("team/reviewers");
  });

  it("still never reviews a PR the bot itself authored, on either new signal", async () => {
    for (const over of [
      { action: "labeled", label: { name: "lastlight:review" } },
      { action: "review_requested", requested_reviewer: { login: BOT_LOGIN } },
    ]) {
      const { json, emitted } = await postPr(connector(), {
        ...over,
        pull_request: {
          number: 42,
          title: "Bot PR",
          body: "",
          labels: [],
          draft: false,
          user: { login: BOT_LOGIN },
        },
      });
      expect(json.filtered).toBe(true);
      expect(emitted).toBeNull();
    }
  });

  it("a label with no name produces nothing rather than an event with an empty label", async () => {
    const { json, emitted } = await postPr(connector(), { action: "labeled", label: {} });
    expect(json.filtered).toBe(true);
    expect(emitted).toBeNull();
  });

  it("a Re-run on OUR check is a review REQUEST, not a synchronize", async () => {
    // `pr.synchronize` is an attention event, which `after-checks`/`on-request`
    // defer — so routing the Re-run there would make the check's own button a
    // no-op, which is precisely what it is advertised as.
    const conn = connector();
    let emitted: any = null;
    conn.on("event", (e) => { emitted = e; });
    const payload = {
      action: "rerequested",
      repository: { full_name: REPO },
      sender: { login: "maintainer", type: "User" },
      check_run: { name: "last-light/review", pull_requests: [{ number: 42 }] },
    };
    const body = JSON.stringify(payload);
    await conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sign(body),
        "x-github-event": "check_run",
        "x-github-delivery": "d",
        "content-type": "application/json",
      },
      body,
    });
    await new Promise((r) => setImmediate(r));
    expect(emitted?.type).toBe("pr.review_requested");
    expect(emitted.requestedReviewer).toBe(BOT_LOGIN);
  });

  it("a Re-run on somebody ELSE's check still means 'the checks changed'", async () => {
    const conn = connector();
    let emitted: any = null;
    conn.on("event", (e) => { emitted = e; });
    const payload = {
      action: "rerequested",
      repository: { full_name: REPO },
      sender: { login: "maintainer", type: "User" },
      check_run: { name: "CI / build", pull_requests: [{ number: 42 }] },
    };
    const body = JSON.stringify(payload);
    await conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sign(body),
        "x-github-event": "check_run",
        "x-github-delivery": "d",
        "content-type": "application/json",
      },
      body,
    });
    await new Promise((r) => setImmediate(r));
    expect(emitted?.type).toBe("pr.synchronize");
  });

  it("an ISSUE label now normalizes too — the widening costs a normalize, not a dispatch", async () => {
    // This used to assert `{ filtered: true }`: an issue label produced no type
    // at all. The issue pipeline made the stage label the trigger, so the
    // delivery is now admitted and the ROUTER drops every label that is not a
    // configured stage — one map lookup, no dispatch.
    const { json, emitted } = await postIssues(connector(), {
      action: "labeled",
      label: { name: "bug" },
    });
    expect(json.accepted).toBe(true);
    expect(emitted?.type).toBe("issue.labeled");
    expect(emitted.addedLabel).toBe("bug");
  });
});

/**
 * POST a signed `issues` webhook and return the response plus any emitted
 * envelope. Defaults to a human sender; pass `sender` to make it the bot.
 */
async function postIssues(
  conn: GitHubWebhookConnector,
  payloadOver: Record<string, unknown> & { repoFullName?: string },
): Promise<{ status: number; json: any; emitted: any | null }> {
  let emitted: any = null;
  conn.on("event", (e) => { emitted = e; });
  const { repoFullName, ...over } = payloadOver;
  const payload = {
    repository: { full_name: repoFullName ?? REPO },
    sender: { login: "maintainer", type: "User" },
    issue: { number: 9, title: "t", body: "", labels: [], user: { login: "alice" } },
    ...over,
  };
  const body = JSON.stringify(payload);
  const res = await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": sign(body),
      "x-github-event": "issues",
      "x-github-delivery": "d",
      "content-type": "application/json",
    },
    body,
  });
  const json = await res.json();
  await new Promise((r) => setImmediate(r));
  return { status: res.status, json, emitted };
}

/**
 * The bot-sender exemption for `issues.labeled` — the single most
 * safety-critical widening in the issue pipeline. `issue-triage` applies the
 * stage label AS THE BOT, so without the exemption the triage → build chain
 * never fires; with it, the loop guard that used to live here is replaced by
 * the router's stage lookup, the dispatch-time label removal, the
 * `hasRunForTrigger` DB fact and the budget ceilings. These tests pin the size
 * of the hole: exactly one action, for exactly one event.
 */
describe("GitHubWebhookConnector — issue stage labels", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  const botSender = { login: BOT_LOGIN, type: "Bot" };

  it("admits a BOT-sent issues.labeled — our own stage write is the trigger", async () => {
    const { status, json, emitted } = await postIssues(connector(), {
      action: "labeled",
      sender: botSender,
      label: { name: "ready-for-agent" },
    });
    expect(status).toBe(202);
    expect(json.accepted).toBe(true);
    expect(emitted?.type).toBe("issue.labeled");
    expect(emitted.addedLabel).toBe("ready-for-agent");
    expect(emitted.issueNumber).toBe(9);
    // The envelope says who sent it, so the router's bot-label-write filter
    // and the build gate's already-built guard see the bot's own write.
    expect(emitted.senderIsBot).toBe(true);
  });

  it("marks a bot by its login alone, and a human as not a bot", async () => {
    const byLogin = await postIssues(connector(), { action: "labeled", sender: { login: BOT_LOGIN, type: "User" }, label: { name: "x" } });
    expect(byLogin.emitted.senderIsBot).toBe(true);
    const other = await postIssues(connector(), { action: "labeled", sender: { login: "renovate[bot]", type: "User" }, label: { name: "x" } });
    expect(other.emitted.senderIsBot).toBe(true);
    const human = await postIssues(connector(), { action: "labeled", sender: { login: "alice", type: "User" }, label: { name: "x" } });
    expect(human.emitted.senderIsBot).toBe(false);
  });

  it("normalizes a HUMAN-sent issues.labeled the same way", async () => {
    const { emitted } = await postIssues(connector(), {
      action: "labeled",
      label: { name: "ready-for-agent" },
    });
    expect(emitted?.type).toBe("issue.labeled");
    expect(emitted.addedLabel).toBe("ready-for-agent");
  });

  it("still filters a BOT-sent issues.opened — the hole is one action wide", async () => {
    const { json, emitted } = await postIssues(connector(), {
      action: "opened",
      sender: botSender,
    });
    expect(json.filtered).toBe(true);
    expect(json.reason).toBe("bot sender");
    expect(emitted).toBeNull();
  });

  it("still filters a BOT-sent comment — the bot cannot reply to itself", async () => {
    const conn = connector();
    let emitted: any = null;
    conn.on("event", (e) => { emitted = e; });
    const payload = {
      action: "created",
      repository: { full_name: REPO },
      sender: botSender,
      issue: { number: 9, title: "t", body: "", labels: [], user: { login: "alice" } },
      comment: { body: "on it" },
    };
    const body = JSON.stringify(payload);
    const res = await conn.honoApp.request("/webhooks/github", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sign(body),
        "x-github-event": "issue_comment",
        "x-github-delivery": "d",
        "content-type": "application/json",
      },
      body,
    });
    const json = await res.json();
    await new Promise((r) => setImmediate(r));
    expect(json.filtered).toBe(true);
    expect(json.reason).toBe("bot sender");
    expect(emitted).toBeNull();
  });

  it("still filters issues.unlabeled — removing a stage label is how a human stops things", async () => {
    const { json, emitted } = await postIssues(connector(), {
      action: "unlabeled",
      label: { name: "ready-for-agent" },
    });
    expect(json.filtered).toBe(true);
    expect(json.reason).toBe("action=unlabeled");
    expect(emitted).toBeNull();
  });

  it("still filters issue.labeled on an UNMANAGED repo", async () => {
    const { json, emitted } = await postIssues(connector(), {
      action: "labeled",
      repoFullName: "someone-else/other",
      label: { name: "ready-for-agent" },
    });
    expect(json.filtered).toBe(true);
    expect(json.reason).toContain("repo not managed");
    expect(emitted).toBeNull();
  });
});

/**
 * The BOARD invalidation hook.
 *
 * Two properties, and the second is the one a later change is most likely to
 * break. The hook sits ABOVE `IGNORED_ACTIONS`, because the signal the board
 * needs most — `closed`, which is how a merged PR or a closed issue leaves its
 * universe — is dropped by that filter. And it must NOT consume the delivery:
 * every event still normalizes and dispatches exactly as it did before.
 */
describe("GitHubWebhookConnector — board invalidation", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  function boardConnector(onBoardChanged: (repo: string) => void): GitHubWebhookConnector {
    return new GitHubWebhookConnector({
      port: 0,
      webhookSecret: SECRET,
      botLogin: BOT_LOGIN,
      onBoardChanged,
    });
  }

  it("fires on a CLOSED issue — the signal IGNORED_ACTIONS drops", async () => {
    // Nothing below the filter will ever hear about this, and a closed issue
    // has to disappear from the board.
    const onBoardChanged = vi.fn();
    const { json } = await postIssues(boardConnector(onBoardChanged), { action: "closed" });

    expect(onBoardChanged).toHaveBeenCalledWith(REPO);
    // And it is STILL filtered — the hook noted it and changed nothing else.
    expect(json.filtered).toBe(true);
  });

  it("is not fired by a same-name repository that isn't the one approved (its id), as dispatch isn't", async () => {
    setRuntimeConfig({ managedRepos: [REPO], requireRepoApproval: true } as unknown as LastLightConfig);
    setInstallationRepos("1", [{ name: REPO, id: 11 }]);
    setStoredRepoIdPins({ [REPO]: 11 });
    try {
      // A connector each: `postIssues` reuses one delivery id, which a connector takes once.
      const deliver = async (id: number) => {
        const onBoardChanged = vi.fn();
        const repository = { id, full_name: REPO, owner: { login: "acme" } };
        await postIssues(boardConnector(onBoardChanged), { action: "closed", installation: { id: 1 }, repository });
        return onBoardChanged;
      };
      expect(await deliver(99)).not.toHaveBeenCalled();
      expect(await deliver(11)).toHaveBeenCalledWith(REPO);
    } finally {
      setStoredRepoIdPins({});
      resetInstallationReposForTests();
    }
  });

  it("fires on an UNLABELED issue — also below the filter", async () => {
    const onBoardChanged = vi.fn();
    const { json } = await postIssues(boardConnector(onBoardChanged), {
      action: "unlabeled",
      label: { name: "ready-for-agent" },
    });

    expect(onBoardChanged).toHaveBeenCalledWith(REPO);
    expect(json.filtered).toBe(true);
  });

  it("fires on a LABELED issue and still emits the envelope", async () => {
    // The note-and-continue property: no `return` after the hook.
    const onBoardChanged = vi.fn();
    const { status, emitted } = await postIssues(boardConnector(onBoardChanged), {
      action: "labeled",
      label: { name: "ready-for-agent" },
    });

    expect(onBoardChanged).toHaveBeenCalledWith(REPO);
    expect(status).toBe(202);
    expect(emitted?.type).toBe("issue.labeled");
  });

  it("stays quiet for an action the board does not render", async () => {
    const onBoardChanged = vi.fn();
    await postIssues(boardConnector(onBoardChanged), { action: "assigned" });
    expect(onBoardChanged).not.toHaveBeenCalled();
  });

  it("stays quiet for an unmanaged repo", async () => {
    // The hook runs above the managed-repo filter, so it does that check itself.
    const onBoardChanged = vi.fn();
    await postIssues(boardConnector(onBoardChanged), {
      action: "closed",
      repoFullName: "someone/else",
    });
    expect(onBoardChanged).not.toHaveBeenCalled();
  });

  it("does not cost the delivery when the hook throws", async () => {
    // A cache that refuses to clear must never drop a webhook.
    const onBoardChanged = vi.fn(() => {
      throw new Error("cache exploded");
    });
    const { status, emitted } = await postIssues(boardConnector(onBoardChanged), {
      action: "labeled",
      label: { name: "ready-for-agent" },
    });

    expect(status).toBe(202);
    expect(emitted?.type).toBe("issue.labeled");
  });
});

/**
 * The PR a Jira ticket follows (#501 plan §8). Like the board hook, it sits
 * above the filters, because Last Light's own PRs are what a ticket follows
 * (the bot-PR filter drops them) and `closed` never reaches the filters; and it
 * must not change what happens to the delivery.
 */
describe("GitHubWebhookConnector — pull-request lifecycle hook", () => {
  beforeEach(() => {
    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
  });
  afterEach(() => resetRuntimeConfigForTests());

  const hooked = (onPullRequestLifecycle: (e: { action: string }) => void) =>
    new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: BOT_LOGIN, onPullRequestLifecycle });

  it.each(["opened", "closed"])("hears the bot's own PR %s, and the delivery is filtered as before", async (action) => {
    const hook = vi.fn();
    const { json } = await postPullRequest(hooked(hook), { action, authorLogin: BOT_LOGIN, senderLogin: BOT_LOGIN });
    await new Promise((r) => setImmediate(r));
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ action, pull_request: expect.objectContaining({ number: 109 }) }));
    expect(json.filtered).toBe(true);
  });

  it("is not told about a same-name repository that isn't the one approved (its id), as dispatch isn't", async () => {
    setRuntimeConfig({ managedRepos: [REPO], requireRepoApproval: true } as unknown as LastLightConfig);
    setInstallationRepos("1", [{ name: REPO, id: 11 }]);
    setStoredRepoIdPins({ [REPO]: 11 });
    try {
      const hook = vi.fn();
      const conn = hooked(hook);
      const deliver = async (id: number) => {
        const body = JSON.stringify({
          action: "opened",
          installation: { id: 1 },
          repository: { id, full_name: REPO, owner: { login: "acme" } },
          sender: { login: BOT_LOGIN, type: "Bot" },
          pull_request: { number: 109, title: "t", body: "<!-- lastlight:jira KAN-7 -->", labels: [], user: { login: BOT_LOGIN } },
        });
        await conn.honoApp.request("/webhooks/github", {
          method: "POST",
          headers: { "x-hub-signature-256": sign(body), "x-github-event": "pull_request", "x-github-delivery": `pr-${id}`, "content-type": "application/json" },
          body,
        });
        await new Promise((r) => setImmediate(r));
      };
      await deliver(99);
      expect(hook).not.toHaveBeenCalled();
      await deliver(11);
      expect(hook).toHaveBeenCalledTimes(1);
    } finally {
      setStoredRepoIdPins({});
      resetInstallationReposForTests();
    }
  });

  it("is not told about other PR actions", async () => {
    const hook = vi.fn();
    await postPullRequest(hooked(hook), { action: "ready_for_review", authorLogin: "alice", senderLogin: "alice" });
    await new Promise((r) => setImmediate(r));
    expect(hook).not.toHaveBeenCalled();
  });

  it("is not told about an unmanaged repo, and a hook that throws costs nothing", async () => {
    setRuntimeConfig({ managedRepos: ["someone-else/other"] } as unknown as LastLightConfig);
    const quiet = vi.fn();
    await postPullRequest(hooked(quiet), { action: "opened", authorLogin: "alice", senderLogin: "alice" });
    expect(quiet).not.toHaveBeenCalled();

    setRuntimeConfig({ managedRepos: [REPO] } as unknown as LastLightConfig);
    const { status } = await postPullRequest(hooked(() => { throw new Error("jira down"); }), {
      action: "opened",
      authorLogin: BOT_LOGIN,
      senderLogin: BOT_LOGIN,
    });
    await new Promise((r) => setImmediate(r));
    expect(status).toBe(200);
  });
});
