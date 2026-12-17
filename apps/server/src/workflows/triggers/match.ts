/**
 * Which workflows' `on:` matchers fit an event (#435 Phase 6, slice 2e). Pure:
 * no guards run here, no config is read, and the definitions are passed in, so
 * the router (and the admin playground) ask the same question of whatever
 * catalog they hold.
 *
 * Must never import `workflows/catalog.ts` or the classifier (see `./guard.ts`).
 */

import {
  isCommandMatcher,
  isEventMatcher,
  isIntentMatcher,
  matcherEvents,
  matcherIntents,
  type CommandMatcher,
  type EventMatcher,
  type IntentMatcher,
  type RequestSurface,
  type TriggerEventType,
  type TriggerMatcher,
  type WorkflowDefinition,
} from "lastlight-workflow-engine/durable";

/** What the router is looking for: an event, a typed command, or a classified request. */
export type TriggerProbe =
  | { kind: "event"; type: TriggerEventType; addedLabel?: string }
  | { kind: "command"; verb: string; surface: "issue" | "pr" }
  | { kind: "intent"; intent: string; surface: RequestSurface };

/** One matcher of one workflow that fits a probe. */
export interface Candidate<M extends TriggerMatcher = TriggerMatcher> {
  workflow: WorkflowDefinition;
  matcher: M;
}

/** Surfaces a command matcher with no `in:` listens on. */
export const DEFAULT_COMMAND_SURFACES: readonly ("issue" | "pr")[] = ["issue", "pr"];
/**
 * Surfaces an intent matcher with no `in:` listens on. Jira is opt-in: a ticket
 * comment reaches a workflow only when it says `in: ["jira"]`.
 */
export const DEFAULT_INTENT_SURFACES: readonly RequestSurface[] = ["issue", "pr", "slack"];

function eventFits(m: EventMatcher, probe: Extract<TriggerProbe, { kind: "event" }>): boolean {
  if (!matcherEvents(m).includes(probe.type)) return false;
  return m.label === undefined || m.label === probe.addedLabel;
}

function commandFits(m: CommandMatcher, probe: Extract<TriggerProbe, { kind: "command" }>): boolean {
  return m.command === probe.verb && (m.in ?? DEFAULT_COMMAND_SURFACES).includes(probe.surface);
}

function intentFits(m: IntentMatcher, probe: Extract<TriggerProbe, { kind: "intent" }>): boolean {
  if (!(m.in ?? DEFAULT_INTENT_SURFACES).includes(probe.surface)) return false;
  const intents = matcherIntents(m);
  return intents.includes("*") || intents.includes(probe.intent);
}

/**
 * Every (workflow, matcher) pair that fits the probe, in the order given
 * (the catalog's name order) and, within a workflow, declaration order. A
 * workflow may contribute more than one matcher; the router runs the first
 * whose guard lets it.
 */
export function candidates(defs: readonly WorkflowDefinition[], probe: TriggerProbe): Candidate[] {
  const out: Candidate[] = [];
  for (const workflow of defs) {
    for (const matcher of workflow.on ?? []) {
      const fits =
        probe.kind === "event"
          ? isEventMatcher(matcher) && eventFits(matcher, probe)
          : probe.kind === "command"
            ? isCommandMatcher(matcher) && commandFits(matcher, probe)
            : isIntentMatcher(matcher) && intentFits(matcher, probe);
      if (fits) out.push({ workflow, matcher });
    }
  }
  return out;
}

/** The typed-command verbs built-ins answer, in the order the router tries them. */
const BUILT_IN_VERB_ORDER = ["retry", "security-review", "verify", "qa-test", "demo"];

/**
 * The verbs any workflow accepts on a surface, in the order the router tries
 * them against a comment: the built-in verbs in their historical order, then
 * every other verb alphabetically. The first verb whose `@bot <verb>` appears
 * in the comment is THE command, wherever in the comment it sits.
 */
export function commandVerbs(defs: readonly WorkflowDefinition[], surface: "issue" | "pr"): string[] {
  const verbs = new Set<string>();
  for (const d of defs) {
    for (const m of d.on ?? []) {
      if (isCommandMatcher(m) && (m.in ?? DEFAULT_COMMAND_SURFACES).includes(surface)) verbs.add(m.command);
    }
  }
  const rank = (v: string) => {
    const i = BUILT_IN_VERB_ORDER.indexOf(v);
    return i === -1 ? BUILT_IN_VERB_ORDER.length : i;
  };
  return [...verbs].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Does the intent matcher name this intent explicitly (not through `"*"`)? */
export function namesIntent(m: IntentMatcher, intent: string): boolean {
  return matcherIntents(m).includes(intent);
}
