/**
 * OTel for durable runs (#435).
 *
 * A durable run executes in many passes, possibly days apart and in another
 * process, so it cannot be one in-memory span the way a YAML run's
 * `lastlight.workflow.run` is. Instead:
 *
 * - **At start** a `lastlight.workflow.run` span is opened and ended at once,
 *   and its ids go on the `workflow_runs` row (`setTraceContext`), exactly
 *   where the YAML engine puts them. Feedback signals attach to it unchanged.
 * - **Each step** that really executes (inside the body: never on replay)
 *   opens a `lastlight.workflow.phase` span whose parent is that recorded run
 *   span, joined by id as a remote context. The executor's own
 *   `lastlight.agent.execute` span (and its turn/tool tree) nests under it,
 *   because the body runs inside the step span's context. A dashboard built on
 *   the YAML tree therefore reads a durable run the same way.
 *
 * All of it is a no-op while telemetry is disabled, and never fails a step.
 */

import { context, trace, SpanStatusCode } from "@opentelemetry/api";
import { runMiddleware, type StepMiddleware } from "lastlight-workflow-engine/durable";
import { isTelemetryEnabled, setSpanAttributes } from "../../telemetry/index.js";
import { parentContext } from "../../telemetry/feedback.js";
import { OI, SpanKind } from "../../telemetry/openinference.js";
import type { StateDb } from "../../state/db.js";
import { logger } from "../../logging/logger.js";

const log = logger("durable-otel");
const tracer = () => trace.getTracer("lastlight");

export const RUN_SPAN = "lastlight.workflow.run";
export const STEP_SPAN = "lastlight.workflow.phase";

/**
 * Open (and end) the run's root span and record it on the row. Idempotent: a
 * row that already has a trace keeps it, so a retried dispatch does not fork
 * the trace.
 */
export async function recordRunTrace(
  store: Pick<StateDb, "runs">,
  run: { runId: string; workflowName: string; owner?: string; repo?: string },
): Promise<void> {
  if (!isTelemetryEnabled()) return;
  try {
    const row = await store.runs.getRun(run.runId);
    if (!row || (row.traceId && row.spanId)) return;
    const span = tracer().startSpan(RUN_SPAN);
    setSpanAttributes(span, {
      [OI.SPAN_KIND]: SpanKind.CHAIN,
      "workflow.name": run.workflowName,
      "workflow.run_id": run.runId,
      "workflow.engine": "durable",
      ...(run.repo ? { repo: run.owner ? `${run.owner}/${run.repo}` : run.repo } : {}),
    });
    span.end();
    const { traceId, spanId } = span.spanContext();
    await store.runs.setTraceContext(run.runId, traceId, spanId);
  } catch (err) {
    log.debug("could not record the durable run's trace", { runId: run.runId, err });
  }
}

/**
 * A span per executed step, parented on the run's recorded span. Register it
 * OUTERMOST, so the span covers the whole body (redaction and the codec's
 * write included).
 */
export function stepSpans(o: {
  runId: string;
  workflowName: string;
  /** The run's recorded trace coordinates (read once, lazily). */
  parent: () => Promise<{ traceId?: string; spanId?: string } | undefined>;
}): StepMiddleware {
  let parent: Promise<ReturnType<typeof parentContext>> | undefined;
  const parentCtx = () =>
    (parent ??= o.parent().then(parentContext, (err: unknown) => {
      log.debug("could not read the durable run's trace", { runId: o.runId, err });
      return undefined;
    }));

  return runMiddleware((name, fn, opts, next) => {
    if (!isTelemetryEnabled()) return next.run(name, fn, opts);
    return next.run(
      name,
      async (env) => {
        const span = tracer().startSpan(STEP_SPAN, {}, (await parentCtx()) ?? context.active());
        setSpanAttributes(span, {
          [OI.SPAN_KIND]: SpanKind.CHAIN,
          "workflow.name": o.workflowName,
          "workflow.run_id": o.runId,
          "workflow.engine": "durable",
          "phase.name": name,
          "step.kind": opts.kind,
        });
        try {
          const out = await context.with(trace.setSpan(context.active(), span), () => fn(env));
          span.setStatus({ code: SpanStatusCode.OK });
          return out;
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
          throw err;
        } finally {
          span.end();
        }
      },
      opts,
    );
  });
}
