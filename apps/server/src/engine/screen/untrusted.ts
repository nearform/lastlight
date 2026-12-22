/**
 * The untrusted-content wrapper referenced in `agent-context/security.md`.
 * Pure and dependency-free, so the pure modules that build prompt blocks
 * (`pr-decisions.ts`, `run-setup.ts`) and the prompt renderer
 * (`prompt-vars.ts`) can use it without the screener's model client.
 */

/** Markers used to delimit untrusted user content inside agent prompts. */
export const UNTRUSTED_OPEN = "<<<USER_CONTENT_UNTRUSTED";
export const UNTRUSTED_CLOSE = "<<<END_USER_CONTENT_UNTRUSTED>>>";

/** What replaces a body line that resembles a marker. */
export const MARKER_LINE_REPLACEMENT = "[line removed: it resembled an untrusted-content marker]";

/**
 * Latin lookalikes for the letters of the markers' words. NFKC already folds
 * fullwidth forms; these are the Cyrillic and Greek letters it leaves alone.
 */
const CONFUSABLES: Record<string, string> = {
  а: "a", в: "b", с: "c", е: "e", ё: "e", н: "h", і: "i", ј: "j", к: "k", м: "m", о: "o", р: "p",
  ѕ: "s", т: "t", у: "y", х: "x", ԁ: "d", ո: "n", ս: "u", ц: "u",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x",
};

/** Characters that read as `<` or `>`. */
const ANGLE_OPEN = /[\u2039\u00ab\u2329\u27e8\u27ea\u276e\ufe64\uff1c\u3008]/g;
const ANGLE_CLOSE = /[\u203a\u00bb\u232a\u27e9\u27eb\u276f\ufe65\uff1e\u3009]/g;

/**
 * A line folded for marker matching: NFKC, lowercased, lookalike letters and
 * angle brackets mapped to ASCII, and every character that is not a letter,
 * digit or angle bracket dropped (whitespace, `_`, `-`, zero-width and soft
 * hyphen alike).
 */
function foldForMarker(line: string): string {
  let out = "";
  for (const ch of line.normalize("NFKC").toLowerCase().replace(ANGLE_OPEN, "<").replace(ANGLE_CLOSE, ">")) {
    const c = CONFUSABLES[ch] ?? ch;
    if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "<" || c === ">") out += c;
  }
  return out;
}

/**
 * Does this body line look like either marker? True when the folded line
 * names the markers' words anywhere (`usercontentuntrusted`) or starts with
 * the close marker's prefix (`<<<end`). Matching is on the folded form, so
 * case, spacing, separators, fullwidth and Cyrillic/Greek lookalikes do not
 * hide a forged marker.
 */
function looksLikeMarker(line: string): boolean {
  const folded = foldForMarker(line);
  return folded.includes("usercontentuntrusted") || folded.startsWith("<<<end");
}

/**
 * Wrap a piece of user-provided content with the untrusted-content delimiters
 * referenced in `agent-context/security.md`. A hostile message can't trick
 * the agent into thinking its payload is outside the wrapper: exact markers
 * in the body are mangled, and any line that resembles one after folding
 * case, spacing and lookalike characters ({@link looksLikeMarker}) is
 * replaced by {@link MARKER_LINE_REPLACEMENT}.
 */
export function wrapUntrusted(
  body: string,
  meta: { source: string; author?: string } = { source: "unknown" },
): string {
  const sanitized = body
    .replaceAll(UNTRUSTED_OPEN, "<<<UCU")
    .replaceAll(UNTRUSTED_CLOSE, "END_UCU>>>")
    .split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/)
    .map((line) => (looksLikeMarker(line) ? MARKER_LINE_REPLACEMENT : line))
    .join("\n");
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
