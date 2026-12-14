/**
 * A port's checklist messages (#435 Phase 2): the YAML `messages:` block of a
 * phase (`on_start` / `on_success` / `on_failure` / `on_skipped_done`) and the
 * workflow's `final_message`, as `ctx.notify` calls carrying checklist meta.
 *
 * On a run with a checklist surface (the definition declares `checklist`) each
 * call edits the one in-place status comment: `start` marks the step running,
 * `success` done, `failure` failed, `skipped` skipped, each with the message's
 * first line as the step's detail, and {@link postFinal} sets the footer.
 * Without one, each message is a plain post and an empty one posts nothing:
 * the YAML engine's legacy per-phase comments. Core decides which
 * (`workflows/durable/checklist.ts`); a port never needs to know.
 *
 * Messages are TEMPLATES rendered over the run vars plus `vars`. Anything
 * that embeds agent output passes the output as a var (`{{result}}` with
 * `{ result }`), never as the template, so `{{…}}` in agent text is posted as
 * written.
 *
 * Plain functions called directly from the port, with the key and event as
 * literals, so the graph extractor follows them and names each node
 * (`notify:<key>:<event>`, `notify:<name>`). Each (key, event) is posted at
 * most once per run.
 */
import type { Json, NotifyMeta, WorkflowContext } from "lastlight-workflow-engine/durable";

/** A phase's YAML `messages:` block. */
export interface PhaseMessages {
  onStart?: string;
  onSuccess?: string;
  onFailure?: string;
  onSkippedDone?: string;
}

/** What happened to the step: `start` running, `success` done, `failure` failed, `skipped` (a `requires_sandbox` skip). */
export type PhaseEvent = "start" | "success" | "failure" | "skipped";

const EVENTS: Record<PhaseEvent, { status: NonNullable<NotifyMeta["status"]>; message: keyof PhaseMessages }> = {
  start: { status: "running", message: "onStart" },
  success: { status: "done", message: "onSuccess" },
  failure: { status: "failed", message: "onFailure" },
  skipped: { status: "skipped", message: "onSkippedDone" },
};

/**
 * Transition the checklist step `key` (a key of the definition's `checklist`)
 * for `event`, with that event's message from `messages` (none: a bare
 * transition). Pass `key` and `event` as literals.
 */
export function phaseNote(
  ctx: WorkflowContext<unknown>,
  key: string,
  event: PhaseEvent,
  messages: PhaseMessages = {},
  vars?: Record<string, Json>,
): Promise<void> {
  const { status, message } = EVENTS[event];
  return ctx.notify(`${key}:${event}`, messages[message] ?? "", vars, { step: key, status });
}

/**
 * The workflow's final result (the YAML `final_message`): the checklist's
 * footer, or one plain post without a checklist. `result` is passed as a var,
 * never as the template. An empty result posts nothing.
 */
export function postFinal(ctx: WorkflowContext<unknown>, name: string, result: string): Promise<void> {
  return ctx.notify(name, "{{result}}", { result }, { footer: true });
}
