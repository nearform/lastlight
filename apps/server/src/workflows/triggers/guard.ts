/**
 * Trigger guards (#435 Phase 6, slice 2c): the named, typed policy functions a
 * workflow's `on:` matcher may carry. The engine knows only their shape
 * (`TriggerGuard` in `lastlight-workflow-engine/durable`); here they get core's
 * input — the event, the workflow being matched, the request, the router's
 * dependencies, the event's memoised facts and a view of the catalog.
 *
 * Built-ins are in `./guards.ts`; a fork or an overlay workflow imports them,
 * or builds its own with {@link defineGuard}, from `lastlight-core/workflows`.
 *
 * Must never import `workflows/catalog.ts` or the classifier: the catalog
 * imports the ports and the ports import these. The catalog and the model
 * calls arrive through {@link GuardInput}
 * (`tests/workflows/triggers/import-cycle.test.ts`).
 */

import type {
  GuardVerdict,
  RequestSurface,
  TriggerGuard,
  WorkflowDefinition,
} from "lastlight-workflow-engine/durable";
import type { EventEnvelope } from "../../connectors/types.js";
import type { StateDb } from "../../state/db.js";
import type { GitHubClient } from "../../engine/github/github.js";
import type { EventFacts } from "./facts.js";
import type { ResolveRepoPolicy } from "./policy.js";

export type { GuardVerdict };

/** What the router hands a guard beyond the event: its own dependencies. */
export interface GuardDeps {
  db?: StateDb;
  github?: GitHubClient | null;
  resolveRepoPolicy?: ResolveRepoPolicy;
}

/** The catalog as a guard sees it (enabled workflows only). */
export interface GuardCatalog {
  /** The enabled workflow claiming a classifier intent, if any. */
  byIntent(intent: string): WorkflowDefinition | undefined;
  /** Does any enabled workflow declare a matcher carrying the guard of that name? */
  hasMatcher(guardName: string): boolean;
}

export interface GuardInput {
  event: EventEnvelope;
  /** The workflow whose matcher is being evaluated. */
  workflow: WorkflowDefinition;
  /** Where a request came from (command and intent matchers). */
  surface?: RequestSurface;
  /** The classified intent (intent matchers). */
  intent?: string;
  /**
   * What the classifier extracted alongside the intent — on Slack, the repo
   * and issue the message names, and a `reject` reason.
   */
  classified?: { repo?: string; issueNumber?: number; reason?: string };
  /** The typed command (command matchers): the verb and the text after it, untrimmed. */
  command?: { verb: string; rest: string };
  deps: GuardDeps;
  facts: EventFacts;
  catalog: GuardCatalog;
}

/** A guard over core's {@link GuardInput}; assignable to the engine's `TriggerGuard`. */
export interface Guard extends TriggerGuard {
  evaluate(input: GuardInput): GuardVerdict | Promise<GuardVerdict>;
}

const GUARD_NAME = /^[a-z][A-Za-z0-9]*$/;

/**
 * Name a policy function as a guard. The name is what the dashboard, the
 * manifest test and `GuardCatalog.hasMatcher` see; a parameterised guard
 * (`slackRepoTarget({ … })`) shares one name across its instances.
 */
export function defineGuard(
  name: string,
  evaluate: (input: GuardInput) => GuardVerdict | Promise<GuardVerdict>,
): Guard {
  if (!GUARD_NAME.test(name)) throw new Error(`invalid guard name "${name}" (lowerCamelCase)`);
  return Object.freeze({ guardName: name, evaluate });
}
