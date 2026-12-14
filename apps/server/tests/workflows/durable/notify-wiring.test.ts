/**
 * A durable run's messages through `bootDurable` (#435 Phase 2, #501 §10):
 * `ctx.notify` posts on the DISPATCH delivery rules (so a Slack answer gets its
 * feedback anchor, as a YAML run's does), and a run started from a chat message
 * gets the dispatcher's closing line from the bridge when it finishes (a
 * durable dispatch returns `queued`, so the dispatcher never posts it). The
 * closing line rides the bridge's `replyPost`, which does what the
 * dispatcher's `envelope.reply` does: a `chat` anchor, no run (the e2e
 * `slack.e2e.test.ts` pins both engines to the same anchors).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#src/engine/feedback/slack.js", async (orig) => ({
  ...(await orig<typeof import("#src/engine/feedback/slack.js")>()),
  registerSlackAnchor: vi.fn(async () => null),
}));

import type { AgentPort } from "lastlight-workflow-engine";
import type { SlackConnector } from "#src/connectors/index.js";
import { registerSlackAnchor } from "#src/engine/feedback/slack.js";
import { registerRunEngine, type StateDb } from "#src/state/db.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { createAdmissionController } from "#src/workflows/admission.js";
import { bootDurable, type DurableBoot } from "#src/workflows/durable/boot.js";
import { DURABLE_ENGINE } from "#src/workflows/durable/bridge.js";
import { definition as answer, FAILURE_NOTE, START_NOTE } from "#src/workflows/durable/workflows/answer.js";
import { LEGS } from "./support/legs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sqlite = LEGS.find((l) => l.name === "sqlite")!;
const ANSWER = "Routing is code; only classification calls a model.";
const SLACK = { triggerId: "slack:T1:C1:111.222", channelId: "C1", threadId: "111.222" };

let db: StateDb;
let boot: DurableBoot | undefined;
const sent: string[] = [];
const slack = {
  sendMessage: vi.fn(async (_channel: string, _thread: string, text: string) => (sent.push(text), `ts-${sent.length}`)),
  updateMessage: vi.fn(async () => {}),
  showTyping: vi.fn(async () => {}),
};

beforeEach(async () => {
  registerRunEngine(DURABLE_ENGINE);
  db = await sqlite.open();
  sent.length = 0;
  vi.mocked(registerSlackAnchor).mockClear();
});

afterEach(async () => {
  await boot?.stop();
  boot = undefined;
  registerRunEngine(DURABLE_ENGINE);
});

async function runSlackAnswer(agent: AgentPort, runId: string): Promise<string | undefined> {
  boot = bootDurable({
    db,
    config: { blobStore: { adapter: "local", root: null }, retentionDays: 30, gateTimeoutHours: null, enabled: true },
    executorConfig: { sandbox: "none" },
    blobs: new MemoryBlobStore(),
    definitions: [answer],
    transport: { github: null as never, slackConnector: slack as unknown as SlackConnector, db, feedbackEnabled: true },
    agent,
    engine: { leaseDurationMs: 2_000, cancelPollMs: 50 },
  });
  const admission = createAdmissionController({ db, resumeOpts: {} as never, maxWorkflows: 2, maxQueueWaitMs: 3_600_000, durable: boot.admission });
  boot.setAdmitNext(() => admission.admitNext());
  await boot.start();
  // What dispatch's durable branch writes for a Slack question with no issue.
  await boot.enqueue({
    id: runId,
    workflow: "answer",
    triggerId: SLACK.triggerId,
    owner: "acme",
    repo: "widget",
    vars: { owner: "acme", repo: "widget", commentBody: "how does routing work?", issueTitle: "", issueBody: "", ...SLACK },
    optionLayers: [],
    context: { taskId: "t", channelId: SLACK.channelId, threadId: SLACK.threadId, replyOnFinish: true },
  });
  await admission.admitNext();
  for (const deadline = Date.now() + 15_000; ; ) {
    await boot.bridge.settled();
    const status = (await db.runs.getRun(runId))?.status;
    if (status === "succeeded" || status === "failed") return status;
    if (Date.now() > deadline) throw new Error(`run did not finish (${status})`);
    await sleep(25);
  }
}

const anchored = () => vi.mocked(registerSlackAnchor).mock.calls.map(([, a]) => a.messageId);

describe("durable run messages on Slack", () => {
  it("posts the start note and the answer into the thread with feedback anchors, then the closing line with a chat one", async () => {
    const agent: AgentPort = {
      runAgent: async () => ({ success: true, output: ANSWER, turns: 1, durationMs: 1 }),
      runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 1 }),
    };
    expect(await runSlackAnswer(agent, "wr-s1")).toBe("succeeded");
    expect(sent).toEqual([START_NOTE, ANSWER, "*answer* completed."]);
    expect(anchored()).toEqual(["ts-1", "ts-2", "ts-3"]);
    expect(vi.mocked(registerSlackAnchor).mock.calls[1]![1]).toMatchObject({ workflowRunId: "wr-s1", workflowName: "answer" });
    const closing = vi.mocked(registerSlackAnchor).mock.calls[2]![1];
    expect(closing).toMatchObject({ workflowName: "chat" });
    expect(closing.workflowRunId).toBeUndefined();
  });

  it("a failed run posts the failure note, then the closing line with the reason", async () => {
    const agent: AgentPort = {
      runAgent: async () => ({ success: false, output: "", error: "provider 500", turns: 1, durationMs: 1 }),
      runCommand: async () => ({ success: true, output: "", turns: 0, durationMs: 1 }),
    };
    expect(await runSlackAnswer(agent, "wr-s2")).toBe("failed");
    expect(sent).toEqual([START_NOTE, FAILURE_NOTE, "*answer* failed: provider 500."]);
  });
});
