/**
 * Where a run's output goes (#501 plan §10): `transportFor`'s rules, pinned per
 * subject on both paths. "dispatch" is what the durable checklist uses; "resume"
 * is what the bridge's run messages (gate messages included) and admission's
 * expiry notice use. Rows marked QUIRK are today's behaviour where it differs
 * from the subject/requester model (the issue gets the output, the Slack thread
 * only "started" / "done"): moving to the model changes those rows on purpose.
 *
 * This replaces `delivery-characterisation.test.ts`, which pinned the same rules
 * through the YAML entry points and went with them (#435).
 */
import { describe, expect, it, vi } from "vitest";
import { transportFor, type DeliveryPath, type TransportDeps } from "#src/notify/transport-for.js";
import type { RunSubject } from "#src/notify/run-subject.js";
import { GitHubTransport } from "#src/notify/transports/github.js";
import { SlackTransport } from "#src/notify/transports/slack.js";
import { JiraTransport } from "#src/notify/transports/jira.js";

const ISSUE = { owner: "acme", repo: "app", number: 42 };
const THREAD = { channel: "C1", thread: "1700.1", viaSlackTrigger: true };
const TICKET = { site: "acme.atlassian.net", key: "KAN-7" };

type Surface = "github" | "slack" | "jira";
interface Where {
  plain: Surface | "nowhere";
  checklist: Surface[];
}

/** Where `transportFor` sends a plain message, and which surfaces get the checklist. */
async function where(subject: RunSubject, path: DeliveryPath, configured: Surface[] = ["github", "slack", "jira"]): Promise<Where> {
  const posted: Surface[] = [];
  const deps = {
    github: configured.includes("github") ? { postComment: vi.fn(async () => (posted.push("github"), 1)) } : null,
    slackConnector: configured.includes("slack") ? { sendMessage: vi.fn(async () => (posted.push("slack"), "1700.2")) } : null,
    jiraClient: configured.includes("jira") ? { addComment: vi.fn(async () => (posted.push("jira"), "10001")) } : null,
    db: {},
    feedbackEnabled: false,
  } as unknown as TransportDeps;
  const t = transportFor(subject, deps, { workflowName: "build", runId: () => "run-1" }, path);
  await t.plain?.post("hello");
  const checklist = t.checklist("run-1", {}, () => {}).map((x): Surface =>
    x instanceof GitHubTransport ? "github" : x instanceof SlackTransport ? "slack" : x instanceof JiraTransport ? "jira" : (() => { throw new Error("unknown transport"); })(),
  );
  expect(t.checklistAvailable).toBe(checklist.length > 0);
  return { plain: posted[0] ?? "nowhere", checklist };
}

describe("transportFor: where a run's output goes", () => {
  it.each<[string, RunSubject, Where, Where]>([
    // [case, subject, on dispatch, on resume]
    ["a GitHub issue", { github: ISSUE }, { plain: "github", checklist: ["github"] }, { plain: "github", checklist: ["github"] }],
    ["a Jira ticket", { jira: TICKET }, { plain: "jira", checklist: ["jira"] }, { plain: "jira", checklist: ["jira"] }],
    [
      "a Slack thread (a slack: run, no issue)",
      { slackThread: THREAD },
      { plain: "slack", checklist: ["slack"] },
      // QUIRK: a resumed run re-attaches no Slack checklist.
      { plain: "slack", checklist: [] },
    ],
    [
      "QUIRK: a slack: run on an issue (the model: output to the issue, the thread only started / done)",
      { github: ISSUE, slackThread: THREAD },
      { plain: "slack", checklist: ["github", "slack"] },
      // On resume it has no checklist anywhere.
      { plain: "slack", checklist: [] },
    ],
    [
      "a build asked for from a thread (keyed on its issue, no slack: trigger)",
      { github: ISSUE, slackThread: { ...THREAD, viaSlackTrigger: false } },
      { plain: "github", checklist: ["github", "slack"] },
      { plain: "github", checklist: ["github"] },
    ],
    [
      "QUIRK: issue number 0",
      { github: { ...ISSUE, number: 0 } },
      { plain: "nowhere", checklist: ["github"] },
      { plain: "nowhere", checklist: [] },
    ],
    [
      "QUIRK: an empty Slack channel / thread",
      { slackThread: { channel: "", thread: "", viaSlackTrigger: true } },
      { plain: "slack", checklist: ["slack"] },
      // Resume counts an empty one as none.
      { plain: "nowhere", checklist: [] },
    ],
    ["no subject", {}, { plain: "nowhere", checklist: [] }, { plain: "nowhere", checklist: [] }],
  ])("%s", async (_case, subject, onDispatch, onResume) => {
    expect(await where(subject, "dispatch")).toEqual(onDispatch);
    expect(await where(subject, "resume")).toEqual(onResume);
  });

  it("falls back from an unconfigured surface: a slack: run on an issue without Slack posts on the issue", async () => {
    const subject: RunSubject = { github: ISSUE, slackThread: THREAD };
    expect(await where(subject, "dispatch", ["github", "jira"])).toEqual({ plain: "github", checklist: ["github"] });
    expect(await where(subject, "resume", ["github", "jira"])).toEqual({ plain: "github", checklist: ["github"] });
  });

  it("posts nowhere for a Jira ticket when Jira isn't configured, not even on the mapped repo", async () => {
    expect(await where({ jira: TICKET }, "dispatch", ["github", "slack"])).toEqual({ plain: "nowhere", checklist: [] });
  });
});
