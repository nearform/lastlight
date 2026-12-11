import { describe, it, expect, vi } from "vitest";
import { noticeActions, readStoredNotice } from "#src/notify/stored-notice.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { JiraClient } from "#src/engine/jira/client.js";
import { markdownToAdf } from "#src/engine/jira/adf.js";

describe("readStoredNotice", () => {
  it("reads a GitHub or a Jira notice", () => {
    expect(readStoredNotice({ surface: "github", commentId: 5 })).toEqual({ surface: "github", commentId: 5 });
    expect(readStoredNotice({ surface: "jira", key: "KAN-1", commentId: "10010" })).toEqual({
      surface: "jira",
      key: "KAN-1",
      commentId: "10010",
    });
  });

  it("reads the shape stored before notices recorded their surface as GitHub", () => {
    expect(readStoredNotice({ commentId: 5 })).toEqual({ surface: "github", commentId: 5 });
  });

  it("rejects anything else, so a malformed row acts on nothing", () => {
    for (const raw of [undefined, null, {}, { commentId: "5" }, { surface: "jira", key: "KAN-1", commentId: 5 }, { surface: "slack", commentId: 5 }]) {
      expect(readStoredNotice(raw)).toBeUndefined();
    }
  });
});

describe("noticeActions", () => {
  const github = { updateComment: vi.fn(async () => {}), deleteComment: vi.fn(async () => {}) };
  const jira = { updateComment: vi.fn(async () => {}), deleteComment: vi.fn(async () => {}) };
  const clients = { github: github as unknown as GitHubClient, jiraClient: jira as unknown as JiraClient };

  it("acts on a Jira notice through the Jira client, by ticket and comment id", async () => {
    const a = noticeActions({ surface: "jira", key: "KAN-1", commentId: "10010" }, { owner: "o", repo: "r" }, clients)!;
    await a.edit("dropped");
    await a.remove();
    expect(jira.updateComment).toHaveBeenCalledWith("KAN-1", "10010", markdownToAdf("dropped"));
    expect(jira.deleteComment).toHaveBeenCalledWith("KAN-1", "10010");
    expect(github.updateComment).not.toHaveBeenCalled();
  });

  it("acts on a GitHub notice through the GitHub client, on the run's repo", async () => {
    await noticeActions({ surface: "github", commentId: 5 }, { owner: "o", repo: "r" }, clients)!.remove();
    expect(github.deleteComment).toHaveBeenCalledWith("o", "r", 5);
  });

  it("is undefined when the surface's client isn't configured", () => {
    expect(noticeActions({ surface: "jira", key: "KAN-1", commentId: "1" }, {}, { github: null })).toBeUndefined();
    expect(noticeActions({ surface: "github", commentId: 5 }, {}, clients)).toBeUndefined();
  });
});
