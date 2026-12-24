/**
 * `ProgressNotifier` — the concrete {@link ProgressReporter} a durable run's
 * checklist (`src/workflows/durable/checklist.ts`) drives.
 *
 * It owns the current {@link ProgressModel}, re-renders once per mutation, and
 * fans the rendered markdown out to every wired transport's `publish()`. It
 * knows nothing about GitHub or Slack — that lives behind
 * {@link NotifierTransport}. Multiple transports can be attached (e.g. a
 * GitHub-triggered build that also mirrors to a Slack thread); each owns its
 * own in-place-update handle.
 *
 * Mutations are serialized through an in-flight chain so two quick transitions
 * can't race on `publish()` and post out of order (or double-create the
 * surface before the first create's handle is stored).
 */
import { renderProgress } from "./render.js";
import { setStep, upsertBefore } from "./model.js";
import type {
  ApprovalNoteMeta,
  NotifierTransport,
  ProgressModel,
  ProgressReporter,
  ProgressStep,
  StepStatus,
} from "./types.js";
import { logger } from "../logging/logger.js";

const log = logger("notifier");

/** What {@link ProgressNotifier.deliver} did with a note, per transport. */
export interface NoteDelivery {
  /** Transports the note went to (0 for an empty note, or none to send to). */
  attempted: number;
  /** Transports that took it. */
  delivered: number;
  /** What the others threw. */
  errors: unknown[];
}

export class ProgressNotifier implements ProgressReporter {
  private model: ProgressModel | null = null;
  private readonly transports: NotifierTransport[];
  private chain: Promise<void> = Promise.resolve();

  constructor(transports: NotifierTransport[]) {
    this.transports = transports.filter(Boolean);
  }

  /** Serialize a mutation + publish so transitions can't interleave. */
  private enqueue(fn: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(fn, fn);
    return this.chain;
  }

  private async publish(): Promise<void> {
    if (!this.model) return;
    const model = this.model;
    const body = renderProgress(model);
    // Best-effort per transport — one platform failing must not block the other.
    await Promise.all(
      this.transports.map((t) =>
        t.publish(body, model).catch((err: unknown) => {
          log.warn("Publish failed", { err });
        }),
      ),
    );
  }

  start(model: ProgressModel): Promise<void> {
    return this.enqueue(async () => {
      this.model = model;
      await this.publish();
    });
  }

  step(key: string, status: StepStatus, detail?: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.model) return;
      this.model = { ...this.model, steps: setStep(this.model.steps, key, status, detail) };
      await this.publish();
    });
  }

  insertStep(step: ProgressStep, beforeKey?: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.model) return;
      this.model = { ...this.model, steps: upsertBefore(this.model.steps, step, beforeKey) };
      await this.publish();
    });
  }

  footer(markdown: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.model) return;
      const footer = markdown.trim() || undefined;
      this.model = { ...this.model, footer };
      await this.publish();
    });
  }

  note(markdown: string): Promise<void> {
    return this.noteTo(this.transports, markdown);
  }

  /**
   * The run's last edit of the status surface, `model` with `line` (the
   * completion line) under it, for the transports that make one
   * ({@link NotifierTransport.publishFinal}). Takes the model rather than
   * using its own: a notifier rebuilt in a fresh process has none until
   * something publishes.
   */
  finalize(model: ProgressModel, line: string): Promise<void> {
    return this.enqueue(async () => {
      this.model = model;
      const finals = this.transports.filter((t) => t.publishFinal);
      if (finals.length === 0) return;
      const body = `${renderProgress(model)}\n\n${line}`;
      await Promise.all(
        finals.map((t) =>
          t.publishFinal!(body, model).catch((err: unknown) => {
            log.warn("Final publish failed", { err });
          }),
        ),
      );
    });
  }

  noteApproval(markdown: string, meta: ApprovalNoteMeta): Promise<void> {
    return this.deliver(markdown, meta).then(() => undefined);
  }

  /**
   * {@link note} (or, with `approval`, {@link noteApproval}) that says what
   * happened: how many transports took the note and what the others threw.
   * Still best effort per transport, each failure logged. For a message that
   * must reach someone, such as a gate's (#635), where the caller retries or
   * falls back.
   */
  deliver(markdown: string, approval?: ApprovalNoteMeta): Promise<NoteDelivery> {
    const op = async (): Promise<NoteDelivery> => {
      const result: NoteDelivery = { attempted: 0, delivered: 0, errors: [] };
      if (!markdown.trim()) return result;
      result.attempted = this.transports.length;
      await Promise.all(
        this.transports.map((t) =>
          // Rich surfaces render interactive controls; the rest post plain text.
          (approval && t.noteApproval ? t.noteApproval(markdown, approval) : t.note(markdown)).then(
            () => {
              result.delivered += 1;
            },
            (err: unknown) => {
              log.warn(approval ? "noteApproval failed" : "note failed", { err });
              result.errors.push(err);
            },
          ),
        ),
      );
      return result;
    };
    const p = this.chain.then(op, op);
    this.chain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  noteTerminal(markdown: string): Promise<void> {
    return this.noteTo(this.transports.filter((t) => t.terminalPing), markdown);
  }

  private noteTo(transports: NotifierTransport[], markdown: string): Promise<void> {
    return this.enqueue(async () => {
      if (!markdown.trim() || transports.length === 0) return;
      await Promise.all(
        transports.map((t) =>
          t.note(markdown).catch((err: unknown) => {
            log.warn("note failed", { err });
          }),
        ),
      );
    });
  }
}
