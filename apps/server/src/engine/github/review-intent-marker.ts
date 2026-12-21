/**
 * The marker the harness puts at the end of every formal review it posts: a
 * random nonce, also written to the state DB with the run's intent row
 * (`review-record.ts`) before the POST, so the harness can tell its own review
 * from any other review submitted under the bot's account.
 *
 * The nonce is minted per POST attempt and stored only in the state DB, which
 * no agent can read; it appears on GitHub only inside the review it marks. A
 * review is the harness's when GitHub returned its id to the harness's own
 * POST, or when its body carries the nonce of an intent the harness wrote.
 */
import { randomBytes } from "node:crypto";

const MARKER_PREFIX = "<!-- lastlight-review-intent: ";
const MARKER_SUFFIX = " -->";
const MARKER_RE = /\n*<!-- lastlight-review-intent: ([0-9a-f]{32}) -->\s*$/;
/** GitHub's body limit for a review (as for a comment). */
const BODY_MAX = 65_536;

/** A fresh nonce for one POST attempt. */
export function newReviewNonce(): string {
  return randomBytes(16).toString("hex");
}

/** `body` with the nonce marker appended, cut so the whole stays within GitHub's limit. */
export function withReviewIntentMarker(body: string, nonce: string): string {
  const marker = `\n\n${MARKER_PREFIX}${nonce}${MARKER_SUFFIX}`;
  const room = BODY_MAX - marker.length;
  let text = body;
  if (text.length > room) {
    const note = "\n\n… (truncated: over GitHub's review length limit)";
    text = text.slice(0, room - note.length);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    text += note;
  }
  return text + marker;
}

/** The nonce a review body ends with, or null. */
export function reviewIntentNonce(body: string | null | undefined): string | null {
  if (!body) return null;
  return MARKER_RE.exec(body)?.[1] ?? null;
}

/** `body` without the trailing marker: the review text as written. */
export function stripReviewIntentMarker(body: string): string;
export function stripReviewIntentMarker(body: string | null): string | null;
export function stripReviewIntentMarker(body: string | null): string | null {
  return body === null ? null : body.replace(MARKER_RE, "");
}
