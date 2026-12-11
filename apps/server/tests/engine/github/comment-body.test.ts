import { describe, it, expect, vi, afterEach } from "vitest";
import { GitHubClient, GITHUB_COMMENT_MAX, fitCommentBody } from "#src/engine/github/github.js";

/**
 * GitHub rejects a comment body over 65,536 characters. The harness posts a
 * reply after the agent has finished, so a rejected one would simply be lost:
 * an over-long body is cut and marked instead.
 */

describe("fitCommentBody", () => {
  it("leaves a body within the limit untouched", () => {
    const body = "x".repeat(GITHUB_COMMENT_MAX);
    expect(fitCommentBody(body)).toBe(body);
  });

  it("cuts an over-long body to the limit and says so", () => {
    const fitted = fitCommentBody("x".repeat(GITHUB_COMMENT_MAX + 10_000));
    expect(fitted.length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX);
    expect(fitted).toMatch(/^x+\n\n… \(truncated: the full text was 75,536 characters, over GitHub's 65,536-character comment limit\)$/);
  });

  it("never splits a surrogate pair at the cut", () => {
    // Emoji (two UTF-16 units each) straddling every possible cut position.
    const fitted = fitCommentBody("😀".repeat(GITHUB_COMMENT_MAX));
    const kept = fitted.slice(0, fitted.indexOf("\n\n… (truncated"));
    expect(kept.length % 2).toBe(0);
    expect(/[\uD800-\uDBFF]$/.test(kept)).toBe(false);
  });
});

describe("GitHubClient sends a fitted body", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function captureFetch(): string[] {
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        sent.push(JSON.parse(init?.body ?? "{}").body);
        return new Response(JSON.stringify({ id: 7 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    return sent;
  }

  it("postComment and updateComment send at most the limit", async () => {
    const sent = captureFetch();
    const client = GitHubClient.withToken("t", "https://gh.test");
    const long = "y".repeat(GITHUB_COMMENT_MAX * 2);

    await client.postComment("acme", "widget", 42, long);
    await client.updateComment("acme", "widget", 7, long);
    await client.postComment("acme", "widget", 42, "short reply");

    expect(sent).toHaveLength(3);
    expect(sent[0].length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX);
    expect(sent[0]).toMatch(/truncated: the full text was 131,072 characters/);
    expect(sent[1].length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX);
    expect(sent[2]).toBe("short reply");
  });
});
