/**
 * Minimal HTML → readable text extractor. No dependencies.
 *
 * Approach (one linear pass over at most EXTRACT_MAX_INPUT_CHARS of input,
 * so a hostile page can't make it quadratic):
 *   1. Strip <script>, <style>, <noscript>, <iframe>, and HTML comments
 *      so the agent never sees code or hidden trackers.
 *   2. Replace block-level tags with newlines so paragraphs stay separated.
 *   3. Drop all other tags.
 *   4. Decode the common named entities and any &#NN; / &#xHH; numeric
 *      escapes.
 *   5. Collapse runs of whitespace; cap output at MAX_BYTES.
 *
 * Not a Readability-style content-only extractor — for that, use Tavily or
 * Exa's native extraction, which the provider clients invoke directly.
 */

export const EXTRACT_MAX_BYTES = 200 * 1024;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "(c)",
  reg: "(R)",
  trade: "(TM)",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_m, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? safeFromCodePoint(code) : _m;
    }
    if (body.startsWith("#")) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? safeFromCodePoint(code) : _m;
    }
    const mapped = NAMED_ENTITIES[body];
    return mapped ?? _m;
  });
}

function safeFromCodePoint(code: number): string {
  if (code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

const BLOCK_TAGS = new Set([
  "p",
  "br",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "nav",
  "aside",
  "ul",
  "ol",
  "li",
  "table",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "hr",
  "pre",
  "code",
  "dl",
  "dt",
  "dd",
  "figure",
  "figcaption",
]);

/**
 * The most HTML a single extraction reads; anything past it is ignored. The
 * fetch path already caps a body at 1 MiB, so this is a backstop.
 */
export const EXTRACT_MAX_INPUT_CHARS = 2 * 1024 * 1024;

/** Elements whose whole content is dropped. */
const DROPPED_ELEMENTS = ["script", "style", "noscript", "iframe"] as const;

/**
 * Test hook: how many input positions the scanner's searches have examined in
 * total. The scanner is linear when this stays a small multiple of the input
 * length, whatever the input.
 */
export const scanStats = { examined: 0 };

/**
 * Lower-case ASCII letters only, so every index in the result is the same
 * index in the input (`String.prototype.toLowerCase` can change the length).
 */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/**
 * `indexOf` over one haystack that never searches a stretch twice: a needle's
 * last answer is reused while the cursor hasn't passed it (and a miss stays a
 * miss for every later position). Every caller's cursor only moves forward, so
 * the searches for one needle cover the input once between them.
 */
class Finder {
  private readonly memo = new Map<string, { from: number; at: number }>();
  constructor(private readonly hay: string) {}

  find(needle: string, from: number): number {
    const m = this.memo.get(needle);
    if (m && m.from <= from && (m.at === -1 || m.at >= from)) return m.at;
    const at = this.hay.indexOf(needle, from);
    scanStats.examined += (at === -1 ? this.hay.length : at) - from;
    this.memo.set(needle, { from, at });
    return at;
  }
}

function isTagNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isTagNameChar(c: number): boolean {
  return isTagNameStart(c) || (c >= 48 && c <= 57);
}

/** Whether `lower` has the element name `name` at `i` followed by a non-word character (or the end). */
function elementAt(lower: string, i: number, name: string): boolean {
  if (!lower.startsWith(name, i)) return false;
  const next = lower.charCodeAt(i + name.length);
  return Number.isNaN(next) || !(isTagNameChar(next) || next === 95 /* _ */);
}

/**
 * The end (exclusive) of a dropped element's closing tag `</name\s*>` at or
 * after `from`, or -1 when there is none.
 */
function closingTagEnd(lower: string, finder: Finder, name: string, from: number): number {
  const close = `</${name}`;
  let at = finder.find(close, from);
  while (at !== -1) {
    let j = at + close.length;
    while (j < lower.length && /\s/.test(lower[j])) j++;
    scanStats.examined += j - (at + close.length);
    if (lower[j] === ">") return j + 1;
    at = finder.find(close, j);
  }
  return -1;
}

export function extractTitle(html: string): string | undefined {
  const src = html.length > EXTRACT_MAX_INPUT_CHARS ? html.slice(0, EXTRACT_MAX_INPUT_CHARS) : html;
  const lower = asciiLower(src);
  const finder = new Finder(lower);
  const open = finder.find("<title", 0);
  if (open === -1) return undefined;
  const gt = finder.find(">", open + 6);
  if (gt === -1) return undefined;
  const close = finder.find("</title>", gt + 1);
  if (close === -1) return undefined;
  const t = decodeEntities(src.slice(gt + 1, close)).replace(/\s+/g, " ").trim();
  return t.length > 0 ? t : undefined;
}

/**
 * Comments and dropped elements removed, block tags turned into newlines and
 * every other tag dropped, in one left-to-right pass. An unterminated comment
 * or dropped element runs to the end of the input (as a browser reads it); a
 * `<` that opens no tag, or whose tag never closes, is kept as text.
 */
function stripMarkup(src: string): string {
  const lower = asciiLower(src);
  const finder = new Finder(lower);
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const lt = finder.find("<", i);
    if (lt === -1) {
      out.push(src.slice(i));
      break;
    }
    out.push(src.slice(i, lt));
    if (lower.startsWith("<!--", lt)) {
      const end = finder.find("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const dropped = DROPPED_ELEMENTS.find((name) => elementAt(lower, lt + 1, name));
    if (dropped) {
      const end = closingTagEnd(lower, finder, dropped, lt + 1 + dropped.length);
      if (end === -1) break;
      i = end;
      continue;
    }
    let j = lt + 1;
    if (lower.charCodeAt(j) === 47 /* / */) j++;
    if (!isTagNameStart(lower.charCodeAt(j))) {
      out.push("<");
      i = lt + 1;
      continue;
    }
    const nameStart = j;
    while (isTagNameChar(lower.charCodeAt(j))) j++;
    scanStats.examined += j - nameStart;
    const name = lower.slice(nameStart, j);
    const after = lower.charCodeAt(j);
    const gt = after === 95 /* _ */ ? -1 : finder.find(">", j);
    if (gt === -1) {
      // Not a tag (or one that never closes): keep the `<` as text.
      out.push("<");
      i = lt + 1;
      continue;
    }
    if (BLOCK_TAGS.has(name)) out.push("\n");
    i = gt + 1;
  }
  return out.join("");
}

export function htmlToText(html: string, maxBytes = EXTRACT_MAX_BYTES): string {
  const src = html.length > EXTRACT_MAX_INPUT_CHARS ? html.slice(0, EXTRACT_MAX_INPUT_CHARS) : html;
  // 1–2. Strip comments and dangerous / noise sections wholesale; block-level
  //      tags become newlines so paragraphs survive; other tags are dropped.
  let s = stripMarkup(src);

  // 3. Decode entities.
  s = decodeEntities(s);

  // 4. Normalize whitespace: collapse runs of spaces/tabs; trim per line;
  //    collapse runs of blank lines.
  s = s.replace(/\r\n?/g, "\n");
  s = s
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line, i, arr) => {
      // collapse 2+ blank lines down to 1
      if (line !== "") return true;
      return arr[i - 1] !== "";
    })
    .join("\n")
    .trim();

  // 5. Byte cap. UTF-8 size approximation by encoding; on overflow, slice
  //    on code-point boundary then re-decode.
  const encoder = new TextEncoder();
  const bytes = encoder.encode(s);
  if (bytes.byteLength <= maxBytes) return s;
  // Decode just the prefix.
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, maxBytes));
}
