/**
 * `on:` on a workflow definition (#435 Phase 6, slice 2b): the shape checks
 * `defineWorkflow` runs over the matchers, and the type relation core relies
 * on (`TriggerEventType` ⊆ the connectors' `EventType`).
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  TRIGGER_EVENT_TYPES,
  defineWorkflow,
  type TriggerEventType,
  type TriggerGuard,
  type TriggerMatcher,
} from "lastlight-workflow-engine/durable";
import type { EventType } from "#src/connectors/types.js";

const guard: TriggerGuard = { guardName: "always", evaluate: () => ({ run: true }) };

function wf(on: readonly TriggerMatcher[]) {
  return defineWorkflow({
    name: "sample",
    version: "1",
    options: z.object({}),
    policy: { gitAccess: "read", workspace: "per-run" },
    on,
    run: async () => ({ success: true, summary: "" }),
  });
}

describe("defineWorkflow on:", () => {
  it("accepts every matcher kind and keeps the list", () => {
    const on: TriggerMatcher[] = [
      { event: "pr.opened" },
      { event: ["pr.opened", "pr.synchronize"], guard },
      { event: "issue.labeled", label: "needs-security" },
      { command: "retry", in: ["pr"], guard },
      { command: "qa-test" },
      { intent: "build", in: ["issue"] },
      { intent: ["dependabot-ci-fix"], in: ["pr", "issue"] },
      { intent: "*", in: ["pr"], tier: "fallback" },
      { intent: "*", in: ["issue"], tier: "claim", guard },
      { intent: ["chat", "question", "status"], in: ["jira"] },
    ];
    expect(wf(on).on).toEqual(on);
  });

  it("leaves a definition without on: untouched", () => {
    const def = defineWorkflow({
      name: "plain",
      version: "1",
      options: z.object({}),
      policy: { gitAccess: "read", workspace: "per-run" },
      run: async () => ({ success: true, summary: "" }),
    });
    expect(def.on).toBeUndefined();
  });

  it.each([
    ["a verb that is not kebab-case", { command: "Retry" }, /invalid command verb "Retry"/],
    ["a verb with a space", { command: "do it" }, /invalid command verb/],
    ["approve as a verb", { command: "approve" }, /reserved command/],
    ["reject as a verb", { command: "reject" }, /reserved command/],
    ["a command on a slack surface", { command: "deploy", in: ["slack"] }, /may name only issue and pr/],
    ["tier on an event matcher", { event: "pr.opened", tier: "fallback" }, /tier is only allowed on an intent matcher/],
    ["tier on a command matcher", { command: "deploy", tier: "claim" }, /tier is only allowed on an intent matcher/],
    ["an unknown tier", { intent: "x", tier: "first" }, /tier must be/],
    ["an unknown event", { event: "issue.closed" }, /unknown event "issue.closed"/],
    ["an empty event list", { event: [] }, /event list is empty/],
    ["in on an event matcher", { event: "pr.opened", in: ["pr"] }, /in is only allowed/],
    ["an unknown surface", { intent: "x", in: ["discord"] }, /unknown surface "discord"/],
    ["\"*\" beside another intent", { intent: ["*", "build"] }, /"\*" must be the only intent/],
    ["an empty intent list", { intent: [] }, /intent list is empty/],
    ["a control intent with no surface", { intent: "chat" }, /control intent "chat" may only be matched with in: \["jira"\]/],
    ["a control intent on slack", { intent: ["question", "status"], in: ["jira", "slack"] }, /control intent "status"/],
    ["approve as an intent", { intent: "approve", in: ["issue"] }, /control intent "approve"/],
    ["two kinds in one matcher", { event: "pr.opened", command: "x" }, /exactly one of event, command or intent/],
    ["no kind at all", { guard }, /exactly one of event, command or intent/],
    ["a guard that is not a TriggerGuard", { event: "pr.opened", guard: { evaluate: () => ({ run: true }) } }, /guard must be a TriggerGuard/],
  ])("rejects %s, naming the workflow and the matcher", (_label, matcher, message) => {
    expect(() => wf([{ event: "pr.opened" }, matcher as unknown as TriggerMatcher])).toThrow(message);
    expect(() => wf([{ event: "pr.opened" }, matcher as unknown as TriggerMatcher])).toThrow(/workflow "sample" on\[1\]/);
  });

  it("every trigger event type is a core EventType", () => {
    expectTypeOf<TriggerEventType>().toExtend<EventType>();
    // The runtime list and the type are one: the list drives validation.
    const asEventTypes: readonly EventType[] = TRIGGER_EVENT_TYPES;
    expect(asEventTypes.length).toBe(new Set(TRIGGER_EVENT_TYPES).size);
  });
});
