/**
 * Jira binding for a run's output (#501 plan §7). In 1c it posts plain
 * messages only: each `note()` is a new comment on the ticket, the markdown
 * converted to ADF — in the triggering comment's thread when a comment started
 * the run. The in-place checklist (`publish`) and re-attaching to it
 * on resume arrive with phase 3, which is why this implements `note` alone.
 */
import type { JiraClient } from "../../engine/jira/client.js";
import { markdownToAdf } from "../../engine/jira/adf.js";
import type { NotifierTransport } from "../types.js";

export interface JiraTransportDeps {
  client: JiraClient;
  /** The ticket key, e.g. `KAN-1`. */
  key: string;
  /** The thread to reply in (its root comment's id); absent ⇒ top-level comments. */
  threadRootId?: string;
}

export class JiraTransport implements Pick<NotifierTransport, "note"> {
  constructor(private readonly deps: JiraTransportDeps) {}

  /** Post one comment; returns its id. */
  async note(markdown: string): Promise<string> {
    const { client, key, threadRootId } = this.deps;
    return client.addComment(key, markdownToAdf(markdown), { parentId: threadRootId });
  }
}
