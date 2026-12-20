import { describe, it, expect, vi } from "vitest";
import { GitHubTransport } from "#src/notify/transports/github.js";
import { SlackTransport } from "#src/notify/transports/slack.js";
import { JiraTransport } from "#src/notify/transports/jira.js";
import type { JiraClient } from "#src/engine/jira/client.js";
import { markdownToAdf } from "#src/engine/jira/adf.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { SlackConnector } from "#src/connectors/slack/connector.js";
import type { ProgressModel } from "#src/notify/types.js";
import { renderProgress } from "#src/notify/render.js";

const MODEL: ProgressModel = {
  title: "build for #18",
  steps: [
    { key: "architect", label: "Architect", status: "done" },
    { key: "executor", label: "Executor", status: "running" },
  ],
};

describe("GitHubTransport", () => {
  it("creates the comment on first publish (storing the id) then edits it", async () => {
    const postComment = vi.fn(async () => 555);
    const updateComment = vi.fn(async () => {});
    const github = { postComment, updateComment } as unknown as GitHubClient;
    const saved: number[] = [];

    const t = new GitHubTransport({
      github, owner: "o", repo: "r", issueNumber: 7, save: (id) => saved.push(id),
    });

    await t.publish("first");
    await t.publish("second");

    expect(postComment).toHaveBeenCalledTimes(1);
    expect(postComment).toHaveBeenCalledWith("o", "r", 7, "first");
    expect(updateComment).toHaveBeenCalledTimes(1);
    expect(updateComment).toHaveBeenCalledWith("o", "r", 555, "second");
    expect(saved).toEqual([555]);
  });

  it("re-attaches to an existing comment id (resume) and only edits", async () => {
    const postComment = vi.fn(async () => 999);
    const updateComment = vi.fn(async () => {});
    const github = { postComment, updateComment } as unknown as GitHubClient;

    const t = new GitHubTransport({ github, owner: "o", repo: "r", issueNumber: 7, commentId: 42 });
    await t.publish("edit me");

    expect(postComment).not.toHaveBeenCalled();
    expect(updateComment).toHaveBeenCalledWith("o", "r", 42, "edit me");
  });

  it("note always posts a fresh comment", async () => {
    const postComment = vi.fn(async () => 1);
    const github = { postComment, updateComment: vi.fn() } as unknown as GitHubClient;
    const t = new GitHubTransport({ github, owner: "o", repo: "r", issueNumber: 7, commentId: 42 });
    await t.note("ping");
    expect(postComment).toHaveBeenCalledWith("o", "r", 7, "ping");
  });

  it("note returns the new comment's id (so a transient notice can be retracted)", async () => {
    const github = { postComment: vi.fn(async () => 99), updateComment: vi.fn() } as unknown as GitHubClient;
    expect(await new GitHubTransport({ github, owner: "o", repo: "r", issueNumber: 7 }).note("queued")).toBe(99);
  });

  it("ignores the structured model — posts markdown only", async () => {
    const postComment = vi.fn(async () => 1);
    const updateComment = vi.fn(async () => {});
    const github = { postComment, updateComment } as unknown as GitHubClient;
    const t = new GitHubTransport({ github, owner: "o", repo: "r", issueNumber: 7 });
    await t.publish("body", MODEL);
    expect(postComment).toHaveBeenCalledWith("o", "r", 7, "body");
  });
});

describe("SlackTransport", () => {
  it("posts the message on first publish (storing the ts) then updates it", async () => {
    const sendMessage = vi.fn(async () => "111.222");
    const updateMessage = vi.fn(async () => {});
    const slack = { sendMessage, updateMessage } as unknown as SlackConnector;
    const saved: string[] = [];

    const t = new SlackTransport({
      slack, channel: "C", thread: "T", save: (ts) => saved.push(ts),
    });

    await t.publish("first");
    await t.publish("second");

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith("C", "T", "first", undefined);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(updateMessage).toHaveBeenCalledWith("C", "111.222", "second", undefined);
    expect(saved).toEqual(["111.222"]);
  });

  it("renders Block Kit from the model while keeping text as the fallback", async () => {
    // Declared with the real arity so the destructure below is typed — the
    // transport calls `sendMessage(channel, thread, text, blocks)`.
    const sendMessage = vi.fn(
      async (
        _channel: string,
        _thread: string | undefined,
        _text: string,
        _blocks?: unknown[],
      ) => "111.222",
    );
    const updateMessage = vi.fn(async () => {});
    const slack = { sendMessage, updateMessage } as unknown as SlackConnector;

    const t = new SlackTransport({ slack, channel: "C", thread: "T" });
    await t.publish(renderProgress(MODEL), MODEL);

    const [, , text, blocks] = sendMessage.mock.calls[0]!;
    // The fallback is the model rendered (from its Slack-safe copy).
    expect(text).toBe(renderProgress(MODEL));
    expect(Array.isArray(blocks)).toBe(true);
    expect((blocks as unknown[]).length).toBeGreaterThan(0);
    // First block is the header derived from the model title.
    expect((blocks as any[])[0].type).toBe("header");
  });

  it("wants a terminal ping (silent edits, no other signal) unlike GitHub", () => {
    const slack = new SlackTransport({ slack: {} as unknown as SlackConnector, channel: "C", thread: "T" });
    const gh = new GitHubTransport({ github: {} as unknown as GitHubClient, owner: "o", repo: "r", issueNumber: 1 });
    expect(slack.terminalPing).toBe(true);
    expect(gh.terminalPing).toBeFalsy();
  });

  it("note returns the message ts", async () => {
    const slack = { sendMessage: vi.fn(async () => "123.4"), updateMessage: vi.fn() } as unknown as SlackConnector;
    expect(await new SlackTransport({ slack, channel: "C", thread: "T" }).note("queued")).toBe("123.4");
  });

  it("note returns nothing when Slack gives no ts", async () => {
    const slack = { sendMessage: vi.fn(async () => undefined), updateMessage: vi.fn() } as unknown as SlackConnector;
    expect(await new SlackTransport({ slack, channel: "C", thread: "T" }).note("x")).toBeUndefined();
  });

  it("re-attaches to an existing ts (resume) and only updates", async () => {
    const sendMessage = vi.fn(async () => "x");
    const updateMessage = vi.fn(async () => {});
    const slack = { sendMessage, updateMessage } as unknown as SlackConnector;

    const t = new SlackTransport({ slack, channel: "C", thread: "T", ts: "900.1" });
    await t.publish("edit");

    expect(sendMessage).not.toHaveBeenCalled();
    expect(updateMessage).toHaveBeenCalledWith("C", "900.1", "edit", undefined);
  });
});

describe("JiraTransport", () => {
  it("note posts one comment on the ticket, in ADF, and returns its id", async () => {
    const client = { addComment: vi.fn(async () => "10010") } as unknown as JiraClient;
    expect(await new JiraTransport({ client, key: "KAN-1" }).note("**hi**")).toBe("10010");
    expect(client.addComment).toHaveBeenCalledWith("KAN-1", markdownToAdf("**hi**"), { parentId: undefined });
  });

  it("note replies in the thread it was given", async () => {
    const client = { addComment: vi.fn(async () => "10010") } as unknown as JiraClient;
    await new JiraTransport({ client, key: "KAN-1", threadRootId: "10001" }).note("hi");
    expect(client.addComment).toHaveBeenCalledWith("KAN-1", markdownToAdf("hi"), { parentId: "10001" });
  });

  const checklistClient = () =>
    ({ addComment: vi.fn(async () => "10020"), updateComment: vi.fn(async () => {}) }) as unknown as JiraClient & {
      addComment: ReturnType<typeof vi.fn>;
      updateComment: ReturnType<typeof vi.fn>;
    };

  it("publish posts the checklist in the thread once, saves its id, then edits it without emailing watchers", async () => {
    const client = checklistClient();
    const save = vi.fn();
    const t = new JiraTransport({ client, key: "KAN-1", threadRootId: "10001", save });
    await t.publish("v1", MODEL);
    await t.publish("v2", MODEL);
    expect(client.addComment).toHaveBeenCalledTimes(1);
    expect(client.addComment).toHaveBeenCalledWith("KAN-1", markdownToAdf("v1"), { parentId: "10001" });
    expect(save).toHaveBeenCalledWith({ jiraKey: "KAN-1", jiraCommentId: "10020" });
    expect(client.updateComment).toHaveBeenCalledWith("KAN-1", "10020", markdownToAdf("v2"), { notifyUsers: false });
  });

  it("publishFinal is a normal edit, so watchers get one email with the finished checklist", async () => {
    const client = checklistClient();
    const t = new JiraTransport({ client, key: "KAN-1", commentId: "10020" });
    await t.publishFinal("done\n\n✅ **explore complete**.", MODEL);
    expect(client.addComment).not.toHaveBeenCalled();
    expect(client.updateComment).toHaveBeenCalledWith("KAN-1", "10020", markdownToAdf("done\n\n✅ **explore complete**."), { notifyUsers: true });
  });

  it("a label-started run's first post (its checklist) becomes the thread its later posts reply in", async () => {
    const client = checklistClient();
    const save = vi.fn();
    const t = new JiraTransport({ client, key: "KAN-1", save, adoptThreadRoot: true });
    await t.publish("checklist", MODEL);
    expect(client.addComment).toHaveBeenNthCalledWith(1, "KAN-1", markdownToAdf("checklist"), { parentId: undefined });
    expect(save).toHaveBeenCalledWith({ jiraThreadRootId: "10020" });
    expect(save).toHaveBeenCalledWith({ jiraKey: "KAN-1", jiraCommentId: "10020" });
    await t.note("What database?");
    expect(client.addComment).toHaveBeenNthCalledWith(2, "KAN-1", markdownToAdf("What database?"), { parentId: "10020" });
  });

  it("adopts no root when the run already has a thread, or when not asked to", async () => {
    const threaded = checklistClient();
    await new JiraTransport({ client: threaded, key: "KAN-1", threadRootId: "10001", adoptThreadRoot: true }).note("a");
    await new JiraTransport({ client: threaded, key: "KAN-1", threadRootId: "10001", adoptThreadRoot: true }).note("b");
    expect(threaded.addComment).toHaveBeenLastCalledWith("KAN-1", markdownToAdf("b"), { parentId: "10001" });
    const plain = checklistClient();
    const t = new JiraTransport({ client: plain, key: "KAN-1" });
    await t.note("a");
    await t.note("b");
    expect(plain.addComment).toHaveBeenLastCalledWith("KAN-1", markdownToAdf("b"), { parentId: undefined });
  });

  it("re-attaches to a resumed run's checklist comment, and wants no completion ping", async () => {
    const client = checklistClient();
    const t = new JiraTransport({ client, key: "KAN-1", commentId: "10020" });
    await t.publish("v3", MODEL);
    expect(client.addComment).not.toHaveBeenCalled();
    expect(client.updateComment).toHaveBeenCalledWith("KAN-1", "10020", markdownToAdf("v3"), { notifyUsers: false });
    expect(t.terminalPing).toBe(false);
  });
});

describe("notifierHandleSaver (both engines' checklist handle saves)", () => {
  it("keeps every transport's handle when they save concurrently (each save is a read-modify-write of one record)", async () => {
    const { notifierHandleSaver } = await import("#src/notify/transport-for.js");
    let notifier: Record<string, unknown> = {};
    // A read that copies the record, then yields before returning it: two
    // unserialized saves both read the empty record before either writes.
    const db = {
      runs: {
        getRun: async () => {
          const copy = { ...notifier };
          await new Promise((r) => setTimeout(r, 5));
          return { scratch: { notifier: copy } };
        },
        mergeScratch: async (_id: string, patch: { notifier: Record<string, unknown> }) => {
          notifier = patch.notifier;
        },
      },
    };
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { save } = notifierHandleSaver(db as never, "run-1", log as never);
    await Promise.all([save({ githubCommentId: 7 }), save({ slackTs: "1.2", slackChannel: "C1", slackThread: "1.0" })]);
    expect(notifier).toEqual({ githubCommentId: 7, slackTs: "1.2", slackChannel: "C1", slackThread: "1.0" });
    expect(log.warn).not.toHaveBeenCalled();
  });
});
