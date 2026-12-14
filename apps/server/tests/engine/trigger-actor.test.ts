import { describe, it, expect } from "vitest";
import { triggerActorTypeFor } from "#src/engine/trigger-actor.js";

const d = (over: Partial<Parameters<typeof triggerActorTypeFor>[0]>) =>
  triggerActorTypeFor({ explicit: undefined, triggerId: undefined, source: undefined, triggerType: "webhook", ...over });

describe("triggerActorTypeFor", () => {
  it("a Jira-started run is jira, though it dispatches as a webhook (#501, 1c)", () => {
    expect(d({ triggerId: "jira:acme.atlassian.net:KAN-1" })).toBe("jira");
    expect(d({ source: "jira" })).toBe("jira");
  });

  it("keeps the existing derivations", () => {
    expect(d({ triggerId: "slack:T1:C1:1.2" })).toBe("slack");
    expect(d({ source: "slack" })).toBe("slack");
    expect(d({ triggerType: "cron" })).toBe("cron");
    expect(d({ triggerType: "api" })).toBe("cli");
    expect(d({ triggerType: "chat" })).toBe("slack");
    expect(d({})).toBe("github");
  });

  it("an explicit actor type wins when it is a known one, and is ignored otherwise", () => {
    expect(d({ explicit: "admin", triggerId: "jira:acme.atlassian.net:KAN-1" })).toBe("admin");
    expect(d({ explicit: "nonsense" })).toBe("github");
  });
});
