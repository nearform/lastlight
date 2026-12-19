/**
 * The untrusted-content wrapper referenced in `agent-context/security.md`.
 * Pure and dependency-free, so the pure modules that build prompt blocks
 * (`pr-decisions.ts`, `run-setup.ts`) and the prompt renderer
 * (`prompt-vars.ts`) can use it without the screener's model client.
 */

/** Markers used to delimit untrusted user content inside agent prompts. */
export const UNTRUSTED_OPEN = "<<<USER_CONTENT_UNTRUSTED";
export const UNTRUSTED_CLOSE = "<<<END_USER_CONTENT_UNTRUSTED>>>";

/**
 * Wrap a piece of user-provided content with the untrusted-content delimiters
 * referenced in `agent-context/security.md`. Strips any pre-existing markers
 * from the body so a hostile message can't trick the agent into thinking its
 * payload is outside the wrapper.
 */
export function wrapUntrusted(
  body: string,
  meta: { source: string; author?: string } = { source: "unknown" },
): string {
  const sanitized = body
    .replaceAll(UNTRUSTED_OPEN, "<<<UCU")
    .replaceAll(UNTRUSTED_CLOSE, "END_UCU>>>");
  const attrs = [`source="${untrustedAttr(meta.source)}"`];
  const author = meta.author ? untrustedAttr(meta.author) : "";
  if (author) attrs.push(`author="${author}"`);
  return `${UNTRUSTED_OPEN} ${attrs.join(" ")}>>>\n${sanitized}\n${UNTRUSTED_CLOSE}`;
}

/**
 * An attribute value for the opening marker. Author names are untrusted (a
 * Jira display name, a Slack name), so everything that could end the
 * attribute or the marker is dropped: quotes, backticks, angle brackets,
 * control characters (newlines included) and the markers' own text. Bounded
 * at 100 characters.
 */
export function untrustedAttr(value: string): string {
  return value
    .replaceAll(UNTRUSTED_OPEN, "")
    .replaceAll(UNTRUSTED_CLOSE, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"'`<>]/g, "")
    .trim()
    .slice(0, 100);
}
