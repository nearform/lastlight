/**
 * The engine's failure note for a failed run nothing else reports (#646): no
 * checklist, not chat-started (that gets the bridge's "failed" line), and no
 * `failure-note` of its own (the convention every built-in follows).
 */
import { describe, expect, it } from "vitest";
import { FAILURE_NOTE_STEP, fallbackFailureNote, postFallbackFailureNote } from "#src/workflows/durable/failure-note.js";
import type { WorkflowRun } from "#src/state/workflow-run-store.js";

const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;
const run = (extra: Partial<WorkflowRun> = {}) =>
  ({ id: "wr-1", workflowName: "security-feedback", durableRunId: "ow-1", context: {}, ...extra }) as unknown as WorkflowRun;

function harness(opts: { hasChecklist?: boolean; steps?: Array<{ stepName: string; status: string }> } = {}) {
  const posted: string[] = [];
  return {
    posted,
    deps: {
      hasChecklist: opts.hasChecklist ?? false,
      steps: async () => opts.steps ?? [],
      post: async (m: string) => void posted.push(m),
      publicUrl: "https://ll.example.com",
      log: noopLog,
    },
  };
}

describe("postFallbackFailureNote", () => {
  it("posts the note, with the run's page, when nothing else says the run failed", async () => {
    const h = harness({ steps: [{ stepName: "agent:scan", status: "failed" }] });
    expect(await postFallbackFailureNote(run(), h.deps)).toBe("posted");
    expect(h.posted).toEqual([
      "`security-feedback` couldn't finish. The details are on the run's page: https://ll.example.com/admin/?run=wr-1&tab=runs&wf=security-feedback.",
    ]);
  });

  it("stays quiet for a run whose checklist already shows the failure", async () => {
    const h = harness({ hasChecklist: true });
    expect(await postFallbackFailureNote(run(), h.deps)).toBe("checklist");
    expect(h.posted).toEqual([]);
  });

  it("stays quiet for a run whose review check turns red (pr-review)", async () => {
    const h = harness();
    expect(await postFallbackFailureNote(run({ scratch: { reviewCheck: { checkRunId: 9 } } as never }), h.deps)).toBe("check");
    expect(h.posted).toEqual([]);
  });

  it("stays quiet for a chat-started run: the bridge's 'failed' line is in its thread", async () => {
    const h = harness();
    expect(await postFallbackFailureNote(run({ context: { replyOnFinish: true } as never }), h.deps)).toBe("chat-line");
    expect(h.posted).toEqual([]);
  });

  it("stays quiet when the workflow posted its own failure-note", async () => {
    const h = harness({ steps: [{ stepName: FAILURE_NOTE_STEP, status: "completed" }] });
    expect(await postFallbackFailureNote(run(), h.deps)).toBe("own-note");
    expect(h.posted).toEqual([]);
  });

  it("still posts when the workflow's own note was attempted but failed to post", async () => {
    const h = harness({ steps: [{ stepName: FAILURE_NOTE_STEP, status: "failed" }] });
    expect(await postFallbackFailureNote(run(), h.deps)).toBe("posted");
  });

  it("posts for a run that failed before its engine run started (no steps to read)", async () => {
    const h = harness();
    expect(await postFallbackFailureNote(run({ durableRunId: undefined }), h.deps)).toBe("posted");
  });

  it("without a public URL, points at the dashboard", () => {
    expect(fallbackFailureNote("answer")).toBe("`answer` couldn't finish. The details are on the Last Light dashboard.");
  });
});
