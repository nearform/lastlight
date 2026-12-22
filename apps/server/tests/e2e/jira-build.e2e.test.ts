/**
 * `build` from a Jira ticket (#501, phase 3), against a FakeJira and FakeGitHub:
 *
 *   a mention classified BUILD → build (no issue number: the generic dispatch
 *   path), its checklist in the mention's thread; the ticket moves to "In
 *   Progress" and links the run (the ticket sync's run start) → guardrails →
 *   the gate → architect → PAUSE at post_architect, its message on the ticket
 *   → a second build request is pointed at the first → a typed
 *   `@<bot> approve` on the ticket resumes it → executor → reviewer → pr: the
 *   PR on FakeGitHub, its body naming the ticket. Then two PRs that name the
 *   ticket but aren't the bot's own (someone else's, and one from a fork) are
 *   opened and closed: the ticket doesn't change. Then the bot's PR's own
 *   webhooks: opened → the ticket links the PR and moves to "In Review";
 *   merged → "Done".
 *
 * The agents do real work in the sandbox checkout and publish with
 * `github_publish`, as in `build.e2e.test.ts`, whose scripted turns these are,
 * named for the ticket. FakeGitHub sends no webhooks, so the scenario delivers
 * the PR's `opened` and `closed` itself, as GitHub would for the bot's PR.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, type ScriptHandle } from "agentic-pi/testing";
import { definition } from "#workflows/build.js";
import { BOT_NAME, JIRA_BOT_ACCOUNT_ID, startHarness, type Harness, type HelperLlmResponder } from "./harness.js";
import { jiraCommentCreated, pullRequest, type JiraActor } from "./payloads.js";
import { FILES, registerBuildScripts, ticketSubject, type BuildSubject } from "./build-fixtures.js";
import { twins } from "./twins.js";

const ALICE: JiraActor = { accountId: "acct-alice", displayName: "Alice Example" };
const MENTION = `[~accountid:${JIRA_BOT_ACCOUNT_ID}]`;
const TICKET = {
  key: "KAN-12",
  summary: "Add a multiply helper",
  description: "`src/math.js` only has `add`. Add `multiply(a, b)` next to it, exported the same way, with a test.",
};
const ASK = `${MENTION} please build this`;

/** The screener says clean; a build ask classifies BUILD, anything else CHAT. */
const helperLlm: HelperLlmResponder = ({ system, user }) => {
  if (/INJECTION:/.test(system)) return "INJECTION: NO\nREASON: NONE";
  return `INTENT: ${/build/i.test(user) ? "BUILD" : "CHAT"}\nREPO: NONE\nISSUE: NONE\nREASON: NONE`;
};

/** Poll until `check` stops throwing, or fail with its last error. */
async function eventually(check: () => void, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

for (const twin of twins("jira-build", definition)) {
  describe(`e2e: build from a Jira ticket (${twin.engine})`, () => {
    let h: Harness;
    let subject: BuildSubject;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        files: FILES,
        jira: { tickets: [TICKET], allowedAccountIds: [ALICE.accountId] },
        helperLlm,
        config: {
          ...twin.options.config,
          // A human's build parks at the plan; the review loop runs through.
          approval: { post_architect: true, post_reviewer: false },
          jira: { transitions: { started: "In Progress", prOpened: "In Review", merged: "Done" } },
        },
      });
      subject = ticketSubject(new URL(h.jira!.url).host, TICKET.key, TICKET.summary);
      scripts = registerBuildScripts(h, { fixCycle: false, subject });
    }, 120_000);

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("builds from a mention, parks at the plan, resumes on a typed approve, and the ticket follows the PR", async () => {
      const jira = h.jira!;
      const r = { owner: h.owner, repo: h.repo };
      const comment = (body: string, parentId?: string) => {
        const c = jira.addHumanComment(TICKET.key, ALICE.accountId, body, parentId);
        return h.deliverJiraWebhook(jiraCommentCreated(TICKET.key, { id: c.id, body, author: ALICE })).then(() => c);
      };

      const asked = await comment(ASK);

      // Parked at post_architect: the run keyed on the ticket, the ticket moved and linked.
      const parked = await h.waitForRun(
        (runs) => runs.find((x) => x.workflowName === "build" && ["paused", "failed", "succeeded"].includes(x.status)),
        { label: "build to park at post_architect", timeoutMs: 180_000 },
      );
      expect(parked.status, JSON.stringify(parked.context)).toBe("paused");
      expect(parked.triggerId).toBe(`jira:${new URL(jira.url).host}:${TICKET.key}`);
      expect(jira.statusOf(TICKET.key)).toBe("In Progress");
      expect(Object.keys(jira.remoteLinks(TICKET.key))).toEqual([`lastlight-run:${parked.id}`]);

      // The checklist, and the gate's message telling the ticket how to answer, in the mention's thread.
      await eventually(() => {
        const gate = jira.botComments(TICKET.key).find((c) => c.markdown.includes("approval required before implementation"));
        expect(gate).toMatchObject({ parentId: asked.id });
        expect(gate!.markdown).toContain(`@${JIRA_BOT_ACCOUNT_ID} \`approve\``);
      }, "the gate's message");
      expect(jira.botComments(TICKET.key)[0]).toMatchObject({ parentId: asked.id });

      // A second build while this one waits: pointed at it, no second run.
      await comment(`${MENTION} build it again`);
      await eventually(
        () => expect(jira.botRepliesOn(TICKET.key).some((c) => c.markdown.includes("A build is already in progress"))).toBe(true),
        "the already-in-progress reply",
      );
      expect((await h.runs()).filter((x) => x.workflowName === "build")).toHaveLength(1);

      // A typed approve, top-level on the ticket: the run resumes to the PR.
      await comment(`${MENTION} approve`);
      const done = await h.waitForRun(
        (runs) => runs.find((x) => x.id === parked.id && ["succeeded", "failed"].includes(x.status)),
        { label: "build to finish", timeoutMs: 240_000 },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const s of scripts) s.assertConsumed();

      // The PR: on the ticket's branch, its body naming the ticket for the sync.
      const [opened] = h.github.pulls();
      expect(opened!.head.ref).toBe(subject.branch);
      expect(opened!.body).toContain(`<!-- lastlight:jira ${TICKET.key} -->`);

      // GitHub's webhooks for the bot's PR: opened, then merged.
      const fields = {
        number: opened!.number,
        title: opened!.title,
        body: opened!.body ?? "",
        headRef: subject.branch,
        headSha: h.git(["rev-parse", subject.branch], h.remoteDir).trim(),
        baseSha: h.mainSha(),
        author: `${BOT_NAME}[bot]`,
      };
      // First, two PRs that name the ticket but aren't the bot's own (#611
      // review): one by someone else, one by the bot's login on a fork. Each
      // carries the marker and the jira- branch; neither may touch the ticket.
      const before = { status: jira.statusOf(TICKET.key), links: Object.keys(jira.remoteLinks(TICKET.key)), notes: jira.botComments(TICKET.key).length };
      const impostors = [
        pullRequest(r, "opened", { ...fields, number: 77, author: "mallory" }),
        (() => {
          const e = pullRequest(r, "opened", { ...fields, number: 78 });
          const p = e.pull_request as Record<string, any>;
          return { ...e, pull_request: { ...p, head: { ...p.head, repo: { ...p.head.repo, full_name: "mallory/widgets" } } } };
        })(),
      ];
      for (const e of impostors) {
        await h.deliverWebhook("pull_request", e);
        const p = e.pull_request as Record<string, unknown>;
        await h.deliverWebhook("pull_request", { ...e, action: "closed", pull_request: { ...p, state: "closed", merged: false } });
      }
      // A rejected PR makes no Jira call, so there's nothing to wait for; a
      // regression would call the local FakeJira, which takes milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect({ status: jira.statusOf(TICKET.key), links: Object.keys(jira.remoteLinks(TICKET.key)), notes: jira.botComments(TICKET.key).length }).toEqual(before);

      const openedEvent = pullRequest(r, "opened", fields);
      await h.deliverWebhook("pull_request", openedEvent);
      await eventually(() => expect(jira.statusOf(TICKET.key)).toBe("In Review"), "the ticket to follow the PR");
      expect(jira.remoteLinks(TICKET.key)[`lastlight-pr:${h.owner}/${h.repo}#${opened!.number}`]).toMatchObject({
        url: `https://github.com/${h.owner}/${h.repo}/pull/${opened!.number}`,
      });

      const pr = openedEvent.pull_request as Record<string, unknown>;
      await h.deliverWebhook("pull_request", { ...openedEvent, action: "closed", pull_request: { ...pr, state: "closed", merged: true } });
      await eventually(() => expect(jira.statusOf(TICKET.key)).toBe("Done"), "the ticket to follow the merge");

      const history = await h.recordHistory();
      expect(history.runs.filter((x) => x.workflow === "build")).toHaveLength(1);
      expect(history.runs.find((x) => x.workflow === "build")!.approvals).toEqual([{ gate: "post_architect", status: "approved" }]);
    }, 420_000);
  });
}
