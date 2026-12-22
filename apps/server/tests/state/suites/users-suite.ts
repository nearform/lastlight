/**
 * `UserStore` — identity upserts, the finders, and the boolean round-trip
 * (issue #205).
 *
 * Bodies moved verbatim from the pre-Phase-3 `tests/state/user-store.test.ts`.
 * The `isTriggerActorType` block that shared that file is a pure predicate with
 * no database at all, so it stayed behind in
 * `tests/state/trigger-actor-type.test.ts`.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import type { StateDb } from "#src/state/db.js";
import { tablesOf } from "#src/state/client.js";
import type { MakeDb, SuiteOpts } from "../store-suite.js";

export function runUsersSuite(makeDb: MakeDb, _opts: SuiteOpts): void {
  describe("UserStore", () => {
    let db: StateDb;

    beforeEach(async () => {
      db = await makeDb();
    });

    describe("UserStore.getOrCreateUserByGithub", () => {
      it("creates a user capturing id/login/name/email/avatar", async () => {
        const user = await db.users.getOrCreateUserByGithub({
          githubId: 42,
          login: "octocat",
          name: "The Octocat",
          email: "octo@example.com",
          avatarUrl: "https://avatars/oct.png",
        });
        expect(user.githubId).toBe(42);
        expect(user.login).toBe("octocat");
        expect(user.name).toBe("The Octocat");
        expect(user.email).toBe("octo@example.com");
        expect(user.avatarUrl).toBe("https://avatars/oct.png");
        expect(user.isBlocked).toBe(false);
        expect(user.emailIsPlaceholder).toBe(false);
        expect(user.lastLoginAt).toBeTruthy();
      });

      it("upserts on github_id — refreshes mutable fields and bumps last_login_at", async () => {
        const first = await db.users.getOrCreateUserByGithub({
          githubId: 42,
          login: "octocat",
          name: "Old Name",
          email: "old@example.com",
        });
        const second = await db.users.getOrCreateUserByGithub({
          githubId: 42,
          login: "octocat-renamed",
          name: "New Name",
          email: "new@example.com",
          avatarUrl: "https://a.png",
        });
        expect(second.id).toBe(first.id); // same row
        expect(second.login).toBe("octocat-renamed");
        expect(second.name).toBe("New Name");
        expect(second.email).toBe("new@example.com");
        expect(second.avatarUrl).toBe("https://a.png");
        // Only one row exists.
        expect((await db.users.findByGithubId(42))?.id).toBe(first.id);
      });

      it("preserves existing name/email/avatar when a refresh omits them", async () => {
        await db.users.getOrCreateUserByGithub({
          githubId: 7,
          login: "a",
          name: "Ada",
          email: "ada@example.com",
          avatarUrl: "https://ada.png",
        });
        const refreshed = await db.users.getOrCreateUserByGithub({ githubId: 7, login: "a" });
        expect(refreshed.name).toBe("Ada");
        expect(refreshed.email).toBe("ada@example.com");
        expect(refreshed.avatarUrl).toBe("https://ada.png");
      });

      it("a login another GitHub id signs in with leaves the old row: it no longer resolves by that login", async () => {
        await db.users.getOrCreateUserByGithub({ githubId: 1, login: "handle", name: "Old Owner", avatarUrl: "https://a/old.png" });
        // The old owner renamed on GitHub; a different account now holds the login.
        const fresh = await db.users.getOrCreateUserByGithub({ githubId: 2, login: "handle", name: "New Owner" });
        expect(fresh.githubId).toBe(2);
        expect((await db.users.findByLogin("handle"))?.githubId).toBe(2);
        const old = await db.users.findByGithubId(1);
        expect(old?.name).toBe("Old Owner");
        expect(old?.login).toBeUndefined();
      });

      it("detachLogin clears the login from a row of another GitHub id only", async () => {
        await db.users.getOrCreateUserByGithub({ githubId: 1, login: "handle" });
        expect(await db.users.detachLogin("handle", 1)).toBe(false);
        expect((await db.users.findByLogin("handle"))?.githubId).toBe(1);
        expect(await db.users.detachLogin("Handle", 9)).toBe(true);
        expect(await db.users.findByLogin("handle")).toBeNull();
      });

      it("is findable by login and email", async () => {
        await db.users.getOrCreateUserByGithub({ githubId: 42, login: "octocat", email: "octo@example.com" });
        expect((await db.users.findByLogin("octocat"))?.githubId).toBe(42);
        expect((await db.users.findByEmail("octo@example.com"))?.login).toBe("octocat");
      });
    });

    describe("UserStore.upsertSlackUser", () => {
      it("never links to a GitHub row with the same email", async () => {
        const gh = await db.users.getOrCreateUserByGithub({
          githubId: 42,
          login: "octocat",
          email: "octo@example.com",
        });
        const slack = await db.users.upsertSlackUser({
          slackUserId: "U123",
          name: "Octo",
          email: "octo@example.com",
        });
        expect(slack.id).not.toBe(gh.id);
        expect(slack.login).toBeUndefined();
        expect(slack.githubId).toBeUndefined();
        expect((await db.users.findByGithubId(42))?.slackUserId).toBeUndefined();
      });

      it("detaches a Slack id an older version linked onto a GitHub row", async () => {
        const gh = await db.users.getOrCreateUserByGithub({ githubId: 7, login: "linked", email: "l@example.com" });
        const { users } = tablesOf(db.client);
        await db.client.update(users).set({ slackUserId: "U-old" }).where(eq(users.id, gh.id));

        const slack = await db.users.upsertSlackUser({ slackUserId: "U-old", name: "Someone", email: "other@example.com" });
        expect(slack.id).not.toBe(gh.id);
        expect(slack.login).toBeUndefined();
        const ghAfter = await db.users.findByGithubId(7);
        expect(ghAfter?.slackUserId).toBeUndefined();
        expect(ghAfter?.email).toBe("l@example.com");
        expect((await db.users.findBySlackUserId("U-old"))?.id).toBe(slack.id);
      });

      it("creates a Slack-only row when no email matches", async () => {
        const slackOnly = await db.users.upsertSlackUser({
          slackUserId: "U999",
          name: "Stranger",
          email: "nobody@example.com",
        });
        expect(slackOnly.login).toBeUndefined();
        expect(slackOnly.githubId).toBeUndefined();
        expect(slackOnly.slackUserId).toBe("U999");
        expect(slackOnly.name).toBe("Stranger");
      });

      it("is idempotent on slack_user_id (fast path re-links, no duplicate row)", async () => {
        const first = await db.users.upsertSlackUser({ slackUserId: "U1", name: "One" });
        const second = await db.users.upsertSlackUser({ slackUserId: "U1", email: "one@example.com" });
        expect(second.id).toBe(first.id);
        expect(second.email).toBe("one@example.com");
        expect(second.name).toBe("One");
      });
    });

  });
}
