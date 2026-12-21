/**
 * Slack binding for the progress notifier. Owns a single message `ts` and
 * edits it in place via `chat.update` on every `publish()`; `note()` posts a
 * fresh threaded message for moments that deserve a real ping (approval
 * prompts, terminal summary) — `chat.update` itself is silent.
 */
import type { SlackConnector } from "../../connectors/slack/connector.js";
import { renderApprovalBlocks, renderProgressBlocks, slackSafe, slackSafeModel } from "../blocks.js";
import { renderProgress } from "../render.js";
import type { ApprovalNoteMeta, NotifierTransport, ProgressModel } from "../types.js";

export interface SlackTransportDeps {
  slack: SlackConnector;
  channel: string;
  thread: string;
  /** Existing status-message ts from a resumed run, if any. */
  ts?: string;
  /** Persist the ts the first time it's created (so resume re-attaches). */
  save?: (ts: string) => void;
  /**
   * Called for EVERY message this transport posts, with its ts (issue #255).
   *
   * Distinct from `save`, which exists to re-attach a resumed run to its one
   * in-place status message. This one is about reactions: a `note()` — the
   * terminal summary, an approval prompt — is a separate message a human can
   * thumb, and it has no `save` because there is nothing to edit later.
   */
  onPost?: (ts: string) => void;
}

export class SlackTransport implements NotifierTransport {
  /** Slack edits are silent and there's no other signal — so it wants the ping. */
  readonly terminalPing = true;
  private ts?: string;

  constructor(private readonly deps: SlackTransportDeps) {
    this.ts = deps.ts;
  }

  async publish(markdown: string, model?: ProgressModel): Promise<void> {
    const { slack, channel, thread } = this.deps;
    // Render Block Kit from the model when available; the fallback text
    // carried alongside the blocks (notifications, accessibility) is the same
    // model rendered from its Slack-safe copy, so the issue title cannot become
    // a link and no field can mention anyone in either one.
    const blocks = model ? renderProgressBlocks(model) : undefined;
    const text = model ? renderProgress(slackSafeModel(model)) : slackSafe(markdown);
    if (this.ts !== undefined) {
      await slack.updateMessage(channel, this.ts, text, blocks);
    } else {
      const ts = await slack.sendMessage(channel, thread, text, blocks);
      if (typeof ts === "string") {
        this.ts = ts;
        this.deps.save?.(ts);
        this.deps.onPost?.(ts);
      }
    }
  }

  async note(markdown: string): Promise<string | void> {
    const { slack, channel, thread } = this.deps;
    const ts = await slack.sendMessage(channel, thread, markdown);
    if (typeof ts === "string") this.deps.onPost?.(ts);
    return typeof ts === "string" ? ts : undefined;
  }

  async noteApproval(markdown: string, meta: ApprovalNoteMeta): Promise<void> {
    const { slack, channel, thread } = this.deps;
    const blocks = renderApprovalBlocks(markdown, meta.workflowRunId);
    const ts = await slack.sendMessage(channel, thread, slackSafe(markdown), blocks);
    if (typeof ts === "string") this.deps.onPost?.(ts);
  }
}
