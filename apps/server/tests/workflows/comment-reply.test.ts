import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TemplateContext } from "#src/workflows/templates.js";

/**
 * `issue-comment`, `pr-comment` and `ticket-comment` reply the way `answer` does (#501 plan §10a):
 * the agent's final message is the reply, and the harness posts it through the
 * run's `postComment` — the same poster, so the same comment author, as every
 * other harness-posted comment. Runs the REAL workflow definitions with a fake
 * agent and asserts what reaches `postComment`. (An empty final message never
 * arrives as a success: the executor reclassifies it as a failure, so it gets
 * the failure note.)
 */

vi.mock("#src/engine/agent-executor.js", () => ({
  executeAgent: vi.fn(),
  executeCommand: vi.fn(),
}));
vi.mock("#src/admin/docker.js", () => ({
  listRunningContainers: vi.fn(async () => []),
}));
vi.mock("#src/workflows/loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/workflows/loader.js")>()),
  loadPromptTemplate: vi.fn((path: string) => `TEMPLATE:${path}`),
}));
vi.mock("child_process", () => ({ execSync: vi.fn() }));

import { executeAgent } from "#src/engine/agent-executor.js";
import { getWorkflow } from "#src/workflows/loader.js";
import { gitAccessProfileForWorkflow, runWorkflow } from "#src/workflows/runner.js";

const mockExecuteAgent = vi.mocked(executeAgent);

const CTX: TemplateContext = {
  owner: "acme",
  repo: "widget",
  issueNumber: 42,
  issueTitle: "Login is slow",
  issueBody: "",
  issueLabels: [],
  commentBody: "@last-light why is login slow?",
  sender: "alice",
  branch: "lastlight/42-login-is-slow",
  taskId: "widget-42",
  issueDir: ".lastlight/issue-42",
  bootstrapLabel: "lastlight:bootstrap",
  timeouts: { agentSeconds: 1800, commandSeconds: 300, untilBashSeconds: 30 },
};

async function postedBy(workflow: string, agent: { success: boolean; output: string; error?: string }) {
  mockExecuteAgent.mockResolvedValue({ turns: 3, durationMs: 100, ...agent });
  const comments: string[] = [];
  const result = await runWorkflow(getWorkflow(workflow), CTX, {} as never, {
    postComment: async (msg) => {
      comments.push(msg);
    },
  });
  return { comments, result };
}

beforeEach(() => {
  mockExecuteAgent.mockReset();
});

describe.each(["issue-comment", "pr-comment", "ticket-comment"])("%s — the harness posts the reply", (workflow) => {
  it("posts the agent's final message as exactly one comment", async () => {
    const { comments, result } = await postedBy(workflow, {
      success: true,
      output: "It's the session lookup — `src/auth.ts:42` queries without an index.",
    });
    expect(result.success).toBe(true);
    expect(comments).toEqual(["It's the session lookup — `src/auth.ts:42` queries without an index."]);
  });

  it("posts one short note when the run fails", async () => {
    const { comments, result } = await postedBy(workflow, { success: false, output: "", error: "boom" });
    expect(result.success).toBe(false);
    expect(comments).toEqual(["I couldn't put together a reply — see the logs for details."]);
  });
});

describe("ticket-comment — a Jira mention gets no GitHub write access", () => {
  it("runs the issue-comment skill with read-only git access", () => {
    expect(getWorkflow("ticket-comment").phases[0]!.skill).toBe("issue-comment");
    expect(gitAccessProfileForWorkflow("ticket-comment")).toBe("read");
  });
});
