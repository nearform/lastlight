/**
 * GitHub replies (#534): the router's and dispatcher's own short replies reach
 * the issue as comments, through the connector's `replyFn`.
 *
 *  - a non-maintainer who mentions the bot is told it acts only for
 *    maintainers, once: their second mention on the thread gets nothing, while
 *    another non-maintainer still gets their own reply;
 *  - a maintainer's `@bot reject <reason>` on a build parked at
 *    `post_architect` gets its confirmation on the issue, and the run ends.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, type ScriptHandle } from "agentic-pi/testing";
import { BOT_NAME, defaultHelperReply, startHarness, type Harness } from "./harness.js";
import { issueComment, issueLabeled } from "./payloads.js";
import { FILES, ISSUE, LABELS, registerBuildScripts } from "./build-fixtures.js";
import { definition as build } from "#src/workflows/durable/workflows/build.js";
import { twins } from "./twins.js";

const MENTION = `@${BOT_NAME}`;
const AUTONOMY = { repos: ["acme/widgets"], stages: { build: { gates: { post_architect: true, post_reviewer: false } } } };

/** Poll until `check` holds, or fail naming `label`. */
async function until(label: string, check: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

for (const twin of twins("github-maintainer-gate")) {
  describe(`e2e: the maintainer gate replies once per person (${twin.engine})`, () => {
    let h: Harness;

    beforeAll(async () => {
      h = await startHarness({ ...twin.options, github: { issues: [ISSUE], existingLabels: LABELS } });
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("tells a non-maintainer once, and each other non-maintainer once", async () => {
      const ref = { owner: h.owner, repo: h.repo };
      const mention = (author: string) =>
        h.deliverWebhook("issue_comment", issueComment(ref, ISSUE, { body: `${MENTION} please build this`, author, association: "CONTRIBUTOR" }));
      const replies = () => h.github.commentsOn(ISSUE.number).filter((b) => b.includes("I only act on requests"));
      // Each mention's outcome, once it's been handled: a silent one posts nothing to wait for.
      const outcomes = () => h.dispatches.filter((d) => d.source === "github");

      await mention("visitor");
      await until("the first mention to be handled", () => outcomes().length === 1);
      expect(outcomes()[0]).toMatchObject({ kind: "replied" });
      expect(replies()).toHaveLength(1);
      expect(replies()[0]).toContain("@visitor");
      expect(replies()[0]).toContain("<!-- lastlight:once maintainer-gate:visitor -->");

      // The second mention finds the reply on the thread and posts nothing.
      await mention("visitor");
      await until("the second mention to be handled", () => outcomes().length === 2);
      expect(outcomes()[1]).toEqual({
        source: "github",
        type: "comment.created",
        kind: "ignored",
        reason: "already replied on this thread (maintainer-gate:visitor)",
      });
      expect(replies()).toHaveLength(1);

      await mention("passer-by");
      await until("the third mention to be handled", () => outcomes().length === 3);
      expect(outcomes()[2]).toMatchObject({ kind: "replied" });
      expect(replies()).toHaveLength(2);
      expect(replies()[1]).toContain("@passer-by");

      expect((await h.runs()).length).toBe(0);
      await h.recordHistory();
    });
  });
}

for (const twin of twins("github-build-reject", build)) {
  describe(`e2e: a build rejected from a GitHub comment (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        files: FILES,
        github: { issues: [ISSUE], existingLabels: LABELS },
        config: { ...twin.options.config, autonomy: AUTONOMY },
        // The approve/reject commands are matched before classification; the screener says clean.
        helperLlm: defaultHelperReply,
      });
      scripts = registerBuildScripts(h, { fixCycle: false });
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("confirms the rejection on the issue and the run ends at the gate", async () => {
      const ref = { owner: h.owner, repo: h.repo };
      await h.deliverWebhook("issues", issueLabeled(ref, ISSUE, "ready-for-agent"));
      const parked = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "build" && r.status === "paused"),
        { label: "build to park at post_architect", timeoutMs: 180_000 },
      );
      // The gate's note (beside the checklist) is posted AFTER the row parks, so
      // reject only once it is on the issue: otherwise the 👀 reaction to the
      // reject comment can land before it and reorder the recorded history.
      await until("the gate note beside the checklist", () => h.github.commentsOn(ISSUE.number).length >= 2, 120_000);

      await h.deliverWebhook("issue_comment", issueComment(ref, ISSUE, { body: `${MENTION} reject the plan is too broad` }));
      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["failed", "succeeded"].includes(r.status)),
        { label: "build to end after the rejection", timeoutMs: 120_000 },
      );
      expect(done.status).toBe("failed");
      // Only the turns before the gate ran.
      scripts[0]!.assertConsumed();
      scripts[1]!.assertConsumed();
      expect(h.github.pulls()).toHaveLength(0);

      await until("the rejection reply on the issue", () =>
        h.github.commentsOn(ISSUE.number).includes("Rejected by maintainer. `build` stopped. Reason: the plan is too broad"),
      );
      // The stage move off `agent-building` is the run's terminal observer, which
      // can land after the reply: record the history once it has (add, then remove).
      await until("the stage label to leave agent-building", () => !h.github.labelsOn(ISSUE.number).includes("agent-building"));
      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "post_architect", status: "rejected" }]);
    }, 600_000);
  });
}

// The dashboard and the CLI reject through the admin API, which has no thread
// to answer in: the run posts the rejection where it posts everything else,
// and its checklist marks the gated step failed rather than leaving it ⏸️.
for (const twin of twins("github-build-reject-dashboard", build)) {
  describe(`e2e: a build rejected from the dashboard (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        files: FILES,
        github: { issues: [ISSUE], existingLabels: LABELS },
        config: { ...twin.options.config, autonomy: AUTONOMY },
        helperLlm: defaultHelperReply,
      });
      scripts = registerBuildScripts(h, { fixCycle: false });
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("posts the rejection on the issue and fails the gated step on the checklist", async () => {
      const ref = { owner: h.owner, repo: h.repo };
      await h.deliverWebhook("issues", issueLabeled(ref, ISSUE, "ready-for-agent"));
      const parked = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "build" && r.status === "paused"),
        { label: "build to park at post_architect", timeoutMs: 180_000 },
      );
      const [gate] = (await h.admin.approvals()).filter((a) => a.workflowRunId === parked.id && a.status === "pending");
      expect(gate?.gate).toBe("post_architect");

      await h.admin.respond(gate!.id, "rejected", "the plan is too broad");
      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["failed", "succeeded"].includes(r.status)),
        { label: "build to end after the rejection", timeoutMs: 120_000 },
      );
      expect(done.status).toBe("failed");
      scripts[0]!.assertConsumed();
      scripts[1]!.assertConsumed();
      expect(h.github.pulls()).toHaveLength(0);

      await until("the rejection on the issue", () =>
        h.github.commentsOn(ISSUE.number).some((c) => /^Rejected by \S+\. `build` stopped\. Reason: the plan is too broad$/.test(c)),
      );
      await until("the architect step failed on the checklist", () =>
        h.github.commentsOn(ISSUE.number).some((c) => c.includes("**Architect**") && !c.includes("⏸️ **Architect**") && c.includes("❌ **Architect**")),
      );
      // The stage move off `agent-building` is the run's terminal observer, which
      // can land after the reply: record the history once it has (add, then remove).
      await until("the stage label to leave agent-building", () => !h.github.labelsOn(ISSUE.number).includes("agent-building"));
      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "post_architect", status: "rejected" }]);
    }, 600_000);
  });
}
