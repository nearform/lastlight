/**
 * Facts about one event that cost a model call, computed at most once however
 * many guards ask (#435 Phase 6, slice 2c). `issueIsQuestion` is shared by the
 * complementary `issueIsQuestion` / `issueIsWork` guards, so `issue.opened`
 * still costs one classifier call.
 *
 * The classifier is INJECTED: this module is imported by the guards, which the
 * built-in ports import, and the classifier's module reads the catalog, which
 * imports the ports.
 */

import type { EventEnvelope } from "../../connectors/types.js";

export interface EventFacts {
  /** Is this new issue a pure question (→ `answer`) rather than work? */
  issueIsQuestion(): Promise<boolean>;
  /** Does this comment add substantive information (→ reporter re-triage)? */
  addsInfo(): Promise<boolean>;
}

/** The model calls behind {@link EventFacts} (the router passes the classifier's). */
export interface FactClassifiers {
  issueIntent(title: string, body: string): Promise<boolean>;
  commentAddsInfo(body: string, context: { issueTitle?: string }): Promise<boolean>;
}

/** Facts for one event; each is computed on first ask and memoised. */
export function createEventFacts(event: EventEnvelope, classify: FactClassifiers): EventFacts {
  let question: Promise<boolean> | undefined;
  let info: Promise<boolean> | undefined;
  return {
    issueIsQuestion: () => (question ??= classify.issueIntent(event.title || "", event.body || "")),
    addsInfo: () => (info ??= classify.commentAddsInfo(event.body, { issueTitle: event.title })),
  };
}
