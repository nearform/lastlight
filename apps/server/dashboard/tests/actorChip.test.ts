/**
 * `ActorChip`'s identity rule: a `users` row is a GitHub identity, so only a
 * GitHub actor (or a legacy row with no type) may wear its name and avatar.
 * The activity feed's `users` map is keyed by the bare handle, so a Slack row
 * whose handle equals a GitHub login would otherwise borrow that person's face.
 */
import { describe, it, expect } from "vitest";
import { chipIdentity } from "../src/components/ActorChip";

const user = { login: "octocat", name: "The Octocat", avatarUrl: "https://a.png" };

describe("chipIdentity", () => {
  it("keeps the users identity for a GitHub actor and a legacy untyped one", () => {
    expect(chipIdentity("github", user)).toBe(user);
    expect(chipIdentity(undefined, user)).toBe(user);
  });

  it("drops it for every other actor type", () => {
    for (const t of ["slack", "jira", "cli", "cron", "admin", "system"] as const) {
      expect(chipIdentity(t, user)).toBeNull();
    }
  });
});
