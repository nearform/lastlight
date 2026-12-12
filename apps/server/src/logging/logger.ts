import pino from "pino";
import pinoPretty from "pino-pretty";
import { trace, isSpanContextValid } from "@opentelemetry/api";
import type { LoggerPort } from "lastlight-workflow-engine";
import { redactSecrets } from "../security/secret-redaction.js";

// Accepted LOG_LEVEL values mirror LoggerPort's methods exactly — no `trace`,
// since the port exposes no `.trace()` and nothing can emit at that level.
const LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;

export function resolveLevel(): string {
  const raw = process.env.LOG_LEVEL?.toLowerCase();
  return raw && (LEVELS as readonly string[]).includes(raw) ? raw : "info";
}

export function resolvePretty(): boolean {
  const fmt = process.env.LOG_FORMAT?.toLowerCase();
  if (fmt === "pretty") return true;
  if (fmt === "json") return false;
  return process.stderr.isTTY === true;
}

export function wrap(p: pino.Logger): LoggerPort {
  return {
    debug: (msg, fields) => (fields ? p.debug(fields, msg) : p.debug(msg)),
    info: (msg, fields) => (fields ? p.info(fields, msg) : p.info(msg)),
    warn: (msg, fields) => (fields ? p.warn(fields, msg) : p.warn(msg)),
    error: (msg, fields) => (fields ? p.error(fields, msg) : p.error(msg)),
    fatal: (msg, fields) => (fields ? p.fatal(fields, msg) : p.fatal(msg)),
    child: (component) => wrap(p.child({ component })),
  };
}

export function traceFields(): Record<string, string> {
  const span = trace.getActiveSpan();
  if (!span) return {};
  const ctx = span.spanContext();
  if (!isSpanContextValid(ctx)) return {};
  return { trace_id: ctx.traceId, span_id: ctx.spanId };
}

function createRootPino(): pino.Logger {
  const options: pino.LoggerOptions = {
    level: resolveLevel(),
    base: undefined, // no pid/hostname — the pod is the identity
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    serializers: { err: pino.stdSerializers.err },
    mixin: traceFields, // stamp trace_id/span_id when a span is active
    messageKey: "msg",
  };
  // Pretty-printing runs in-process rather than as a worker transport: a
  // transport would receive each line before the redacting stream could see it.
  const dest = resolvePretty() ? pinoPretty({ destination: 2 }) : pino.destination(2);
  return pino(options, redactingStream(dest));
}

/**
 * Wrap a log destination so every serialized line has its registered secret
 * values masked before it is written (`security/secret-redaction.ts`). Works on
 * the finished line, so it covers `msg`, every field and an `err` stack alike,
 * whatever a call site put in them.
 */
export function redactingStream(dest: { write(line: string): unknown }): pino.DestinationStream {
  return { write: (line: string) => void dest.write(redactSecrets(line)) };
}

const rootLogger = wrap(createRootPino());

export function logger(component: string): LoggerPort {
  return rootLogger.child(component);
}
