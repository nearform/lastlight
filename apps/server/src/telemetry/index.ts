import { context, SpanStatusCode, trace, metrics, type Span, type SpanOptions } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter as OTLPTraceExporterProto } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPTraceExporter as OTLPTraceExporterJson } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter as OTLPMetricExporterProto } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPMetricExporter as OTLPMetricExporterJson } from "@opentelemetry/exporter-metrics-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import type { OtelConfig } from "../config/config.js";
import { otelCollectorSandboxEndpoint } from "../sandbox/egress-firewall-config.js";
import type { SandboxEgressMode } from "../sandbox/sandbox-networks.js";
import { logger } from "../logging/logger.js";

const log = logger("otel");

export type TelemetryPrimitive = string | number | boolean;
export type TelemetryAttributes = Record<string, unknown>;

export const OTEL_SANDBOX_ENV_ALLOWLIST = [
  "OTEL_SERVICE_NAME",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OTEL_TRACES_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_LOGS_EXPORTER",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
  "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
  "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT",
  "OTEL_ATTRIBUTE_COUNT_LIMIT",
  "OTEL_BSP_MAX_QUEUE_SIZE",
  "OTEL_BSP_SCHEDULE_DELAY",
  "OTEL_METRIC_EXPORT_INTERVAL",
] as const;

const METRIC_ATTR_ALLOWLIST = new Set([
  "workflow.name",
  "phase.name",
  "repo",
  "sandbox.backend",
  "model",
  "runtime",
  "surface",
  "success",
  "stop_reason",
  "github.profile",
  // Feedback signals (issue #255). Low-cardinality by construction — five
  // sentiments, a dozen emoji, two sources, four anchor kinds — so they are
  // safe as metric dimensions. The reactor is deliberately NOT here: it is a
  // person, and it would make every series unbounded.
  "feedback.source",
  "feedback.sentiment",
  "feedback.emoji",
  "feedback.anchor.kind",
  // Sandbox sweep (issue #106). `SweepTrigger` is a closed union of four —
  // cron | manual | startup | library — so it is bounded by construction. It is
  // also the dimension the `{trigger="cron"}` liveness query selects on: absent
  // here, `safeMetricAttributes` drops it and every sweep series is emitted flat.
  "trigger",
]);

const EXPLICIT_CONTENT_ATTR_ALLOWLIST = new Set([
  "message.content",
  "tool.result",
  "tool.output",
  "error.stack",
]);

let sdk: NodeSDK | undefined;
let enabled = false;
let includeContent = false;

/**
 * Resolve the OTLP/HTTP encoding for a signal from the standard env vars —
 * signal-specific (`OTEL_EXPORTER_OTLP_{TRACES,METRICS}_PROTOCOL`) wins over the
 * generic `OTEL_EXPORTER_OTLP_PROTOCOL`, defaulting to `http/protobuf` (the OTLP
 * spec default). We bundle only the two HTTP transports; `grpc` (or anything
 * unrecognized) warns and falls back to protobuf. Protobuf is the right default:
 * many OTLP backends (e.g. Arize Phoenix) accept protobuf only and 415 on JSON.
 */
export function resolveOtlpProtocol(signalEnv: string | undefined): "http/protobuf" | "http/json" {
  const raw = (signalEnv || process.env.OTEL_EXPORTER_OTLP_PROTOCOL || "").trim().toLowerCase();
  if (raw === "http/json") return "http/json";
  if (raw === "" || raw === "http/protobuf") return "http/protobuf";
  log.warn("Unsupported OTEL_EXPORTER_OTLP_PROTOCOL; using http/protobuf", { raw });
  return "http/protobuf";
}

function makeTraceExporter() {
  return resolveOtlpProtocol(process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL) === "http/json"
    ? new OTLPTraceExporterJson()
    : new OTLPTraceExporterProto();
}

function makeMetricExporter() {
  return resolveOtlpProtocol(process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL) === "http/json"
    ? new OTLPMetricExporterJson()
    : new OTLPMetricExporterProto();
}
const tracer = () => trace.getTracer("lastlight");
const meter = () => metrics.getMeter("lastlight");

function primitive(value: unknown): TelemetryPrimitive | undefined {
  if (typeof value === "string") return value.length > 1024 ? value.slice(0, 1021) + "…" : value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return undefined;
}

export function isTelemetryEnabled(): boolean {
  return enabled;
}

export function telemetryIncludesContent(): boolean {
  return includeContent;
}

/**
 * Set attributes DIRECTLY on a span, bypassing {@link safeSpanAttributes}' content
 * scrubber. Use only for values that are non-sensitive by construction (span
 * kinds, token counts, cost, model ids) or that the caller has already gated
 * behind the include-content flag — the scrubber's `token`/`prompt`/`content`
 * regex would otherwise silently strip OpenInference keys like
 * `llm.token_count.prompt` and `input.value`. No-op when telemetry is disabled or
 * the span is undefined. Strings are truncated to a generous limit; non-finite
 * numbers and other non-primitives are skipped.
 */
export function setSpanAttributes(span: Span | undefined, attrs: TelemetryAttributes = {}): void {
  // A defined span implies telemetry is enabled (withSpan hands out undefined
  // when it isn't), so gating on the span alone is sufficient — and keeps this
  // unit-testable with a stub span without booting the SDK.
  if (!span) return;
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === "string") {
      span.setAttribute(key, value.length > 4096 ? value.slice(0, 4095) + "…" : value);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      span.setAttribute(key, value);
    } else if (typeof value === "boolean") {
      span.setAttribute(key, value);
    }
  }
}

export function safeSpanAttributes(attrs: TelemetryAttributes = {}): Record<string, TelemetryPrimitive> {
  const out: Record<string, TelemetryPrimitive> = {};
  for (const [key, value] of Object.entries(attrs)) {
    const explicitlyAllowedContent = EXPLICIT_CONTENT_ATTR_ALLOWLIST.has(key);
    if (!explicitlyAllowedContent && (/prompt|body|stack|secret|token|headers?/i.test(key) || /(^|\.)content$/i.test(key))) continue;
    const p = primitive(value);
    if (p !== undefined) out[key] = p;
  }
  return out;
}

export function safeMetricAttributes(attrs: TelemetryAttributes = {}): Record<string, TelemetryPrimitive> {
  const out: Record<string, TelemetryPrimitive> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (!METRIC_ATTR_ALLOWLIST.has(key)) continue;
    const p = primitive(value);
    if (p !== undefined) out[key] = p;
  }
  return out;
}

export async function initTelemetry(config: OtelConfig, opts: { packageVersion?: string } = {}): Promise<void> {
  enabled = false;
  includeContent = config.includeContent === true;
  if (!config.enabled) return;
  try {
    if (!process.env.OTEL_SERVICE_NAME) process.env.OTEL_SERVICE_NAME = config.serviceName;
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.serviceName,
      ...(opts.packageVersion ? { [ATTR_SERVICE_VERSION]: opts.packageVersion } : {}),
    });
    // Metrics are opt-out: a traces-only backend (e.g. Arize Phoenix) rejects the
    // OTLP metrics signal, so skip the reader entirely when disabled — the meter()
    // API then hands back a no-op meter and recordExecutionMetrics/… silently do
    // nothing, while traces still flow.
    const metricsEnabled = config.metrics !== false;
    sdk = new NodeSDK({
      resource,
      traceExporter: makeTraceExporter(),
      ...(metricsEnabled
        ? { metricReader: new PeriodicExportingMetricReader({ exporter: makeMetricExporter() }) }
        : {}),
    });
    if (!metricsEnabled) log.info("Metrics disabled (traces only)");
    await sdk.start();
    enabled = true;
  } catch (err) {
    sdk = undefined;
    enabled = false;
    if (config.strict) throw err;
    log.warn("Initialization failed; continuing without telemetry", { err });
  }
}

export async function shutdownTelemetry(): Promise<void> {
  if (!sdk) return;
  const active = sdk;
  sdk = undefined;
  enabled = false;
  await active.shutdown().catch((err: unknown) => {
    log.warn("Shutdown failed", { err });
  });
}

export async function withSpan<T>(name: string, attrs: TelemetryAttributes, fn: (span: Span | undefined) => Promise<T> | T): Promise<T> {
  if (!enabled) return await fn(undefined);
  const spanOptions: SpanOptions = { attributes: safeSpanAttributes(attrs) };
  const span = tracer().startSpan(name, spanOptions);
  return await context.with(trace.setSpan(context.active(), span), async () => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function recordExecutionMetrics(surface: "workflow" | "phase" | "agent" | "chat", attrs: TelemetryAttributes = {}): void {
  if (!enabled) return;
  const metricAttrs = safeMetricAttributes({ ...attrs, surface });
  const m = meter();
  const durationMs = typeof attrs.durationMs === "number" ? attrs.durationMs : undefined;
  const costUsd = typeof attrs.costUsd === "number" ? attrs.costUsd : undefined;
  const inputTokens = typeof attrs.inputTokens === "number" ? attrs.inputTokens : undefined;
  const outputTokens = typeof attrs.outputTokens === "number" ? attrs.outputTokens : undefined;
  if (durationMs !== undefined) m.createHistogram("lastlight.execution.duration_ms").record(durationMs, metricAttrs);
  if (costUsd !== undefined) m.createCounter("lastlight.execution.cost_usd").add(costUsd, metricAttrs);
  if (inputTokens !== undefined) m.createCounter("lastlight.execution.input_tokens").add(inputTokens, metricAttrs);
  if (outputTokens !== undefined) m.createCounter("lastlight.execution.output_tokens").add(outputTokens, metricAttrs);
  m.createCounter("lastlight.execution.count").add(1, metricAttrs);
}

/** What one sandbox sweep observed and did. Mirrors the summary log event so the
 *  two signals never disagree — see {@link recordSandboxSweep}. */
export interface SandboxSweepCounts {
  pvcsFound: number;
  pvcsLive: number;
  pvcsStale: number;
  pvcsCurrent: number;
  deletedStale: number;
  deletedOverCap: number;
  deletedFailed: number;
  durationMs: number;
}

/**
 * Metrics for one sweep run, emitted whether or not anything was reclaimed.
 *
 * The `runs` counter is the liveness signal: a job that stops running stops
 * incrementing it, which is directly alertable
 * (`increase(lastlight_sandbox_sweep_runs_total[2h]) == 0`) without parsing logs
 * or depending on log retention. `pvcs{state="found"}` climbing while `deleted`
 * stays flat is a sweep that runs but never reclaims.
 *
 * Deletions are split by the policy that evicted (`stale` vs `over_cap`) because
 * the two call for different responses — shortening `retentionHours` versus
 * raising `maxIdlePVCs` — and a combined total hides which one is binding.
 */
export function recordSandboxSweep(counts: SandboxSweepCounts, attrs: TelemetryAttributes = {}): void {
  if (!enabled) return;
  const metricAttrs = safeMetricAttributes(attrs);
  const m = meter();
  m.createCounter("lastlight.sandbox.sweep.runs").add(1, metricAttrs);
  m.createHistogram("lastlight.sandbox.sweep.duration_ms").record(counts.durationMs, metricAttrs);
  const deleted = m.createCounter("lastlight.sandbox.sweep.deleted");
  deleted.add(counts.deletedStale, { ...metricAttrs, policy: "stale" });
  deleted.add(counts.deletedOverCap, { ...metricAttrs, policy: "over_cap" });
  m.createCounter("lastlight.sandbox.sweep.delete_failures").add(counts.deletedFailed, metricAttrs);
  // A gauge, not a counter: this is the population observed this run, not a
  // cumulative total. OTel attributes are flat, so the breakdown the log event
  // nests under `pvcs` becomes a `state` dimension here.
  const pvcs = m.createGauge("lastlight.sandbox.sweep.pvcs");
  pvcs.record(counts.pvcsFound, { ...metricAttrs, state: "found" });
  pvcs.record(counts.pvcsLive, { ...metricAttrs, state: "live" });
  pvcs.record(counts.pvcsStale, { ...metricAttrs, state: "stale" });
  pvcs.record(counts.pvcsCurrent, { ...metricAttrs, state: "current" });
}

export function recordWorkflowRunStart(attrs: TelemetryAttributes = {}): void {
  if (enabled) meter().createCounter("lastlight.workflow.run.started").add(1, safeMetricAttributes({ ...attrs, surface: "workflow" }));
}

/**
 * One increment per cron FIRE, keyed by `cron.name` / `cron.status`.
 *
 * Counts fires, not the runs a fire dispatches — a zero-discovery fire
 * dispatches nothing, so `lastlight.workflow.run.started` cannot show that a
 * backstop cron is alive (issue #341).
 */
export function recordCronFire(attrs: TelemetryAttributes = {}): void {
  if (enabled) meter().createCounter("lastlight.cron.fire").add(1, safeMetricAttributes({ ...attrs, surface: "cron" }));
}

export function recordWorkflowRunEnd(attrs: TelemetryAttributes = {}): void {
  recordExecutionMetrics("workflow", attrs);
}

export function recordError(surface: string, error: unknown, attrs: TelemetryAttributes = {}): void {
  if (!enabled) return;
  const span = trace.getActiveSpan();
  const errAttrs = safeSpanAttributes({ ...attrs, surface, "error.message": error instanceof Error ? error.message : String(error), "error.name": error instanceof Error ? error.name : "Error" });
  span?.addEvent("lastlight.error", errAttrs);
  span?.setStatus({ code: SpanStatusCode.ERROR, message: errAttrs["error.message"] as string | undefined });
  meter().createCounter("lastlight.errors").add(1, safeMetricAttributes({ ...attrs, surface }));
}

/**
 * Safe, non-secret OTEL descriptors passed through to a sandbox alongside
 * the collector endpoint — span/resource labels only, never headers or the
 * real backend endpoint.
 */
const OTEL_SANDBOX_LABEL_ENV = [
  "OTEL_SERVICE_NAME",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OTEL_TRACES_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_LOGS_EXPORTER",
] as const;

/**
 * OTEL env for the **docker** backend, where pi-coding-agent runs *inside*
 * the container. The sandbox is pointed at the in-network collector by its
 * static IP — it never learns the real backend endpoint or its auth
 * headers (those stay host-side on the collector). Reached directly by IP
 * on the sandbox's own network (`mode`: the collector holds an address on
 * both), so it traverses neither the SNI firewall nor DNS.
 */
export function getDockerSandboxOtelEnv(
  env: NodeJS.ProcessEnv = process.env,
  mode: SandboxEgressMode = "strict",
): Record<string, string> {
  const out: Record<string, string> = {
    OTEL_EXPORTER_OTLP_ENDPOINT: otelCollectorSandboxEndpoint(mode),
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
  };
  for (const key of OTEL_SANDBOX_LABEL_ENV) {
    const value = env[key];
    if (value && !/[\r\n']/.test(value)) out[key] = value;
  }
  return out;
}

/**
 * Env var naming an OTLP collector a kubernetes or smol sandbox may export to:
 * one inside the sandbox's own network (an in-cluster collector Service) that
 * holds the backend credentials itself, as the docker stack's sidecar does.
 */
export const SANDBOX_OTEL_ENDPOINT_ENV = "LASTLIGHT_SANDBOX_OTEL_ENDPOINT";

/**
 * OTEL env for the **kubernetes** and **smol** backends, where the agent runs
 * in a pod or micro-VM the agent controls. Neither has a harness-written
 * collector the way docker does, so the sandbox gets span/resource labels only
 * — never the operator's backend endpoint or its auth headers (the agent can
 * read its own env) — plus `LASTLIGHT_SANDBOX_OTEL_ENDPOINT` when the operator
 * runs a credential-holding collector the sandbox can reach.
 */
export function getContainerSandboxOtelEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const endpoint = env[SANDBOX_OTEL_ENDPOINT_ENV]?.trim();
  if (endpoint && !/[\r\n'\s]/.test(endpoint)) {
    out.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
    out.OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf";
  }
  for (const key of OTEL_SANDBOX_LABEL_ENV) {
    const value = env[key];
    if (value && !/[\r\n']/.test(value)) out[key] = value;
  }
  return out;
}

/**
 * OTEL env for the **in-process** backends (gondolin / none), where
 * pi-coding-agent runs in the harness process rather than a container —
 * its own telemetry already inherits the harness SDK. This forwards the
 * host's OTEL_* config into the sandbox shell env for child processes the
 * agent spawns. There is no in-network collector reachable from a gondolin
 * VM, so the real endpoint/headers are forwarded directly; unsafe values
 * (newline / single-quote, which would break downstream shell quoting) are
 * dropped with a warning rather than forwarded.
 */
export function getOtelEnvForSandbox(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of OTEL_SANDBOX_ENV_ALLOWLIST) {
    const value = env[key];
    if (!value) continue;
    // The docker backend shell-quotes each value as `KEY='value'` when
    // building `--sandbox-env`, so a newline or single-quote in the value
    // would break the wrap and make docker.ts throw — aborting the whole
    // agent run. Drop the unsafe value here (with a warning) instead, so
    // telemetry forwarding degrades gracefully rather than taking the run
    // down with it. OTLP header values legitimately almost never contain a
    // single quote; when they do, the operator gets a clear log line.
    if (/[\r\n']/.test(value)) {
      log.warn("Not forwarding OTEL env var: value contains a newline or single quote", { key });
      continue;
    }
    out[key] = value;
  }
  return out;
}
