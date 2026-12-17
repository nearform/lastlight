/**
 * `on:` triggers — what a workflow reacts to (#435 Phase 6, slice 2).
 *
 * A definition lists matchers: an event (`{ event: "pr.opened" }`), a typed
 * `@bot <verb>` command (`{ command: "retry", in: ["pr"] }`) or a classified
 * request (`{ intent: "build", in: ["issue"] }`), each optionally narrowed by a
 * guard. Guards are app policy (core's `lastlight-core/workflows` exports
 * them); the engine only knows their shape, so `evaluate` takes `never` here
 * and core's guards narrow it to their own input type.
 *
 * Design: `docs/plans/durable-workflows/migration/phase-6-slice-2-router.md`.
 */

import { RESERVED_CONTROL_INTENTS } from "../core/intents.js";

/**
 * The event types a workflow may react to. A subset of core's `EventType`
 * (core pins that with a type test): the ones a workflow can be dispatched
 * for. Chat (`message`) and Jira comments reach workflows through `{ intent }`.
 */
export const TRIGGER_EVENT_TYPES = [
  "issue.opened",
  "issue.reopened",
  "issue.labeled",
  "pr.opened",
  "pr.synchronize",
  "pr.reopened",
  "pr.labeled",
  "pr.review_requested",
  "pr.checks_failed",
  "pr.checks_passed",
  "pr.checks_settled",
  "comment.created",
  "ticket.labeled",
] as const;

export type TriggerEventType = (typeof TRIGGER_EVENT_TYPES)[number];

/** Where a request (a typed command or a classified comment) came from. */
export const REQUEST_SURFACES = ["issue", "pr", "slack", "jira"] as const;
export type RequestSurface = (typeof REQUEST_SURFACES)[number];

/** A guard's answer: run (optionally adding context), skip with a reason, or reply instead. */
export type GuardVerdict =
  | { run: true; context?: Readonly<Record<string, unknown>> }
  | { run: false; reason: string }
  | { reply: string; once?: string };

/** A named, typed policy function narrowing a matcher (built by core's `defineGuard`). */
export interface TriggerGuard {
  readonly guardName: string;
  evaluate(input: never): GuardVerdict | Promise<GuardVerdict>;
}

/** An event, optionally only when `label` was the label added. */
export interface EventMatcher {
  event: TriggerEventType | readonly TriggerEventType[];
  label?: string;
  guard?: TriggerGuard;
}

/** A typed `@bot <verb>` comment on an issue or PR. */
export interface CommandMatcher {
  command: string;
  in?: readonly ("issue" | "pr")[];
  guard?: TriggerGuard;
}

/**
 * A classified request. `"*"` matches any intent. Tier `claim` suppresses the
 * normal and fallback intent matchers on the same request; `fallback` runs only
 * when nothing else ran or replied.
 */
export interface IntentMatcher {
  intent: string | readonly string[];
  in?: readonly RequestSurface[];
  tier?: "claim" | "fallback";
  guard?: TriggerGuard;
}

export type TriggerMatcher = EventMatcher | CommandMatcher | IntentMatcher;

const VERB = /^[a-z][a-z0-9-]*$/;
/** Typed commands the harness owns: gate decisions, never a workflow's verb. */
const RESERVED_VERBS = new Set(["approve", "reject"]);
const EVENTS = new Set<string>(TRIGGER_EVENT_TYPES);
const SURFACES = new Set<string>(REQUEST_SURFACES);
const CONTROL_INTENTS = new Set<string>(RESERVED_CONTROL_INTENTS);

export function isEventMatcher(m: TriggerMatcher): m is EventMatcher {
  return "event" in m;
}
export function isCommandMatcher(m: TriggerMatcher): m is CommandMatcher {
  return "command" in m;
}
export function isIntentMatcher(m: TriggerMatcher): m is IntentMatcher {
  return "intent" in m;
}

/** The event types a matcher names, as a list. */
export function matcherEvents(m: EventMatcher): readonly TriggerEventType[] {
  return typeof m.event === "string" ? [m.event] : m.event;
}

/** The intents a matcher names, as a list (`["*"]` for the wildcard). */
export function matcherIntents(m: IntentMatcher): readonly string[] {
  return typeof m.intent === "string" ? [m.intent] : m.intent;
}

/**
 * Shape checks on a definition's `on:` list; throws naming the workflow and
 * the matcher. `defineWorkflow` runs it, so a bad matcher fails at import.
 */
export function validateTriggerMatchers(workflow: string, on: readonly TriggerMatcher[]): void {
  on.forEach((m, i) => {
    const where = `workflow "${workflow}" on[${i}]`;
    const kinds = [isEventMatcher(m), isCommandMatcher(m), isIntentMatcher(m)].filter(Boolean).length;
    if (kinds !== 1) throw new Error(`${where}: a matcher names exactly one of event, command or intent`);
    if (m.guard !== undefined && (typeof m.guard.guardName !== "string" || typeof m.guard.evaluate !== "function")) {
      throw new Error(`${where}: guard must be a TriggerGuard (use defineGuard)`);
    }
    if ("tier" in m && !isIntentMatcher(m)) throw new Error(`${where}: tier is only allowed on an intent matcher`);
    if (isEventMatcher(m)) {
      const events = matcherEvents(m);
      if (events.length === 0) throw new Error(`${where}: event list is empty`);
      for (const e of events) {
        if (!EVENTS.has(e)) throw new Error(`${where}: unknown event "${e}" (one of ${TRIGGER_EVENT_TYPES.join(", ")})`);
      }
      if ("in" in m) throw new Error(`${where}: in is only allowed on a command or intent matcher`);
      return;
    }
    if (isCommandMatcher(m)) {
      if (!VERB.test(m.command)) throw new Error(`${where}: invalid command verb "${m.command}" (lower-case kebab-case)`);
      if (RESERVED_VERBS.has(m.command)) {
        throw new Error(`${where}: "${m.command}" is a reserved command (the harness owns approve/reject)`);
      }
      for (const s of m.in ?? []) {
        if (s !== "issue" && s !== "pr") throw new Error(`${where}: a command matcher's in may name only issue and pr, not "${s}"`);
      }
      return;
    }
    const intents = matcherIntents(m);
    if (intents.length === 0) throw new Error(`${where}: intent list is empty`);
    if (intents.length > 1 && intents.includes("*")) throw new Error(`${where}: "*" must be the only intent`);
    for (const s of m.in ?? []) {
      if (!SURFACES.has(s)) throw new Error(`${where}: unknown surface "${s}" (one of ${REQUEST_SURFACES.join(", ")})`);
    }
    if (m.tier !== undefined && m.tier !== "claim" && m.tier !== "fallback") {
      throw new Error(`${where}: tier must be "claim" or "fallback"`);
    }
    const control = intents.filter((x) => CONTROL_INTENTS.has(x));
    if (control.length > 0 && !(m.in && m.in.length > 0 && m.in.every((s) => s === "jira"))) {
      throw new Error(
        `${where}: control intent "${control[0]}" may only be matched with in: ["jira"] (the harness handles it everywhere else)`,
      );
    }
  });
}
