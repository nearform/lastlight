/**
 * Core's step middlewares (#435, decision 22), registered per run by
 * `services.ts` in this order (outermost first):
 *
 * 1. {@link redaction}: every step output and error passes through
 *    `secret-redaction.ts` before anything records it. Registered ahead of the
 *    codec, so the codec only ever writes redacted values.
 * 2. {@link blobCodec} (decision 18): every step output goes to the run's
 *    BlobStore namespace first, and the engine memoizes only a small ref.
 *
 * Both act INSIDE the step body (first execution only), except the codec's
 * decode, which runs AROUND it: a replayed step returns the recorded ref, and
 * the decode turns it back into the value on every execution.
 */

import { createHash } from "node:crypto";
import {
  StepTimeoutError,
  isCancellation,
  runMiddleware,
  type Json,
  type StepMiddleware,
} from "lastlight-workflow-engine/durable";
import { redactSecrets, redactSecretsDeep } from "../../security/secret-redaction.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { RunBlobs } from "../../storage/namespaces.js";

// ── Redaction ────────────────────────────────────────────────────────────────

/**
 * Mask every known credential value in a step's output, and in the message of
 * an error it throws, before the engine or the codec records either. A
 * cancellation or a timeout passes through untouched: the engine tells them
 * apart by class, and neither carries step data.
 */
export function redaction(): StepMiddleware {
  return runMiddleware((name, fn, opts, next) =>
    next.run(
      name,
      async (env) => {
        try {
          return redactSecretsDeep(await fn(env));
        } catch (err) {
          throw redactedStepError(err);
        }
      },
      opts,
    ),
  );
}

function redactedStepError(err: unknown): unknown {
  if (isCancellation(err) || err instanceof StepTimeoutError || !(err instanceof Error)) return err;
  const message = redactSecrets(err.message);
  const stack = err.stack ? redactSecrets(err.stack) : undefined;
  if (message === err.message && stack === err.stack) return err;
  // A copy, never a mutation: the original may be shared (a cached error, a
  // rejection another lane also awaits).
  const copy = new Error(message);
  copy.name = err.name;
  if (stack) copy.stack = stack;
  return copy;
}

// ── Blob codec (decision 18) ─────────────────────────────────────────────────

/** What the engine memoizes for a step instead of its output. */
export interface BlobRef {
  $blob: { ref: string; sha256: string; bytes: number };
}

export function isBlobRef(v: unknown): v is BlobRef {
  const b = (v as BlobRef | null)?.$blob;
  return !!b && typeof b === "object" && typeof b.ref === "string" && typeof b.sha256 === "string";
}

/** A recorded output whose blob is missing or no longer matches its hash. */
export class StepOutputIntegrityError extends Error {
  constructor(runId: string, step: string, why: string) {
    super(`run ${runId}, step "${step}": recorded output ${why}`);
    this.name = "StepOutputIntegrityError";
  }
}

/** One path segment for a step name: `/` and the like escaped, never `.` or `..`. */
function stepSegment(name: string): string {
  const seg = encodeURIComponent(name);
  return seg === "." || seg === ".." ? `%2E${seg.slice(1)}` : seg;
}

/** The run-relative key of a step output. Content-addressed, so a retry that returns the same value writes the same key. */
export function stepOutputKey(stepName: string, sha256: string): string {
  return `steps/${stepSegment(stepName)}/${sha256}`;
}

/**
 * Write each step's output to `runs/<runId>/steps/<step>/<sha256>` FIRST, then
 * hand the engine only `{ ref, sha256, bytes }`. A crash between the two
 * leaves an orphan blob (garbage), never a dangling ref. On every execution
 * the recorded ref is read back, its hash verified, and the value returned,
 * so workflow code never sees the difference. A missing or altered blob fails
 * the run loudly (`StepOutputIntegrityError`): replay must never continue
 * from a value it cannot vouch for.
 *
 * The value is stored wrapped (`{ "value": … }`) so a step that returns
 * nothing round-trips as `undefined`. Reads are cached for the execution.
 */
export function blobCodec(store: BlobStore, runId: string): StepMiddleware {
  const blobs = new RunBlobs(store, runId);
  const cache = new Map<string, unknown>();

  const decode = async (step: string, recorded: unknown): Promise<unknown> => {
    // A value recorded before the codec existed, or by a step that bypassed it.
    if (!isBlobRef(recorded)) return recorded;
    const { ref, sha256 } = recorded.$blob;
    if (cache.has(ref)) return cache.get(ref);
    let bytes: Buffer;
    try {
      bytes = await blobs.read(ref);
    } catch (err) {
      throw new StepOutputIntegrityError(runId, step, `is missing from the blob store (${ref}): ${(err as Error).message}`);
    }
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new StepOutputIntegrityError(runId, step, `does not match its hash (${ref})`);
    }
    const value = (JSON.parse(bytes.toString("utf-8")) as { value?: unknown }).value;
    cache.set(ref, value);
    return value;
  };

  return runMiddleware(async (name, fn, opts, next) => {
    const recorded = await next.run<unknown>(
      name,
      async (env) => {
        const value = await fn(env);
        const text = JSON.stringify({ value });
        const sha256 = createHash("sha256").update(text).digest("hex");
        const ref = stepOutputKey(name, sha256);
        const { bytes } = await blobs.put(ref, Buffer.from(text, "utf-8"));
        // The value is already known for this execution: no read-back.
        cache.set(ref, JSON.parse(text).value);
        return { $blob: { ref, sha256, bytes } } satisfies BlobRef as unknown as Json;
      },
      opts,
    );
    return (await decode(name, recorded)) as never;
  });
}
