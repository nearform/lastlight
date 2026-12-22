// Atlassian Document Format (ADF) ↔ markdown (issue #501). Jira REST v3 comment
// bodies and issue descriptions are ADF, not markdown, so the connector converts
// both ways: ADF→markdown to feed a ticket into the agent's context, markdown→ADF
// to post note()/reply() text back. Pure — no logging, no IO.
//
// The ProgressModel→ADF checklist renderer lives with the notifier transport
// (Phase 3), not here, the same way the Slack transport owns its Block Kit.

/** A minimal ADF node — enough of the shape for the nodes we read and emit. */
export interface AdfNode {
  type: string;
  content?: AdfNode[];
  text?: string;
  marks?: AdfMark[];
  attrs?: Record<string, unknown>;
}
export interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}
export interface AdfDoc {
  type: "doc";
  version: number;
  content: AdfNode[];
}

// ---------------------------------------------------------------------------
// ADF → markdown
// ---------------------------------------------------------------------------

/** Render an ADF document (or a loose node array) to markdown. */
export function adfToMarkdown(doc: AdfDoc | AdfNode | null | undefined): string {
  if (!doc || !Array.isArray(doc.content)) return "";
  return renderBlocks(doc.content).trim();
}

function renderBlocks(nodes: AdfNode[]): string {
  return nodes.map(renderBlock).join("\n\n");
}

function renderBlock(node: AdfNode): string {
  switch (node.type) {
    case "paragraph":
      return renderInline(node.content);
    case "heading": {
      const level = clamp(Number(node.attrs?.level) || 1, 1, 6);
      return "#".repeat(level) + " " + renderInline(node.content);
    }
    case "bulletList":
      return (node.content ?? []).map((li) => renderListItem(li, "- ")).join("\n");
    case "orderedList":
      return (node.content ?? []).map((li, i) => renderListItem(li, `${i + 1}. `)).join("\n");
    case "blockquote":
      return renderBlocks(node.content ?? [])
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    case "codeBlock": {
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language : "";
      const code = (node.content ?? []).map((n) => n.text ?? "").join("");
      return "```" + lang + "\n" + code + "\n```";
    }
    case "rule":
      return "---";
    default:
      // Unknown block: recurse if it has children, else treat as inline.
      return node.content ? renderBlocks(node.content) : renderInline([node]);
  }
}

function renderListItem(item: AdfNode, marker: string): string {
  const inner = renderBlocks(item.content ?? []);
  const pad = " ".repeat(marker.length);
  return inner
    .split("\n")
    .map((line, i) => (i === 0 ? marker + line : pad + line))
    .join("\n");
}

function renderInline(nodes?: AdfNode[]): string {
  if (!nodes) return "";
  return nodes.map(renderInlineNode).join("");
}

function renderInlineNode(node: AdfNode): string {
  switch (node.type) {
    case "text":
      return applyMarks(node.text ?? "", node.marks);
    case "hardBreak":
      return "\n";
    // A smart link stores its href on `attrs.url` with no child text — render the
    // url, or markdown links silently vanish from the ticket's enriched context.
    case "inlineCard":
      return typeof node.attrs?.url === "string" ? node.attrs.url : "";
    case "mention":
      return typeof node.attrs?.text === "string"
        ? node.attrs.text
        : `@${node.attrs?.id ?? ""}`;
    case "emoji":
      return typeof node.attrs?.text === "string"
        ? node.attrs.text
        : node.attrs?.shortName
          ? `:${node.attrs.shortName}:`
          : "";
    default:
      return node.content ? renderInline(node.content) : "";
  }
}

function applyMarks(text: string, marks?: AdfMark[]): string {
  if (!marks?.length) return text;
  const has = (t: string) => marks.find((m) => m.type === t);
  let out = text;
  // Inline code can't carry other formatting in markdown, so it wins over
  // strong/em; a link still wraps the outside.
  if (has("code")) {
    out = "`" + out + "`";
  } else {
    if (has("em")) out = "*" + out + "*";
    if (has("strong")) out = "**" + out + "**";
    if (has("strike")) out = "~~" + out + "~~";
  }
  const link = has("link");
  if (link) out = `[${out}](${String(link.attrs?.href ?? "")})`;
  return out;
}

// ---------------------------------------------------------------------------
// markdown → ADF
// ---------------------------------------------------------------------------

/**
 * Convert markdown to an ADF document. Covers the constructs the harness emits
 * in note()/reply() text: paragraphs, ATX headings, bullet/numbered lists,
 * fenced code blocks, `>` blockquotes, and inline links/bold/italic/code. Bold is
 * `**bold**`; italic is `*italic*` or `_italic_`, the underscore form only where
 * CommonMark would take it: an underscore touching a letter or digit (or another
 * underscore) on its outer side doesn't open or close emphasis, so identifiers
 * (`some_snake_case`, `__init__`) and URLs with underscores are not mangled. The
 * harness's own notes use `_…_` (the reply gate's "Just reply to this thread").
 */
export function markdownToAdf(markdown: string): AdfDoc {
  const text =
    markdown.length > MAX_ADF_MARKDOWN_CHARS ? `${markdown.slice(0, MAX_ADF_MARKDOWN_CHARS)}\n\n…(truncated)` : markdown;
  return { type: "doc", version: 1, content: blocksFromMarkdown(text) };
}

/** Deepest `>` nesting parsed as its own quote; deeper prefixes are read as text of the innermost. */
const MAX_QUOTE_DEPTH = 8;

function blocksFromMarkdown(markdown: string, quoteDepth = 0): AdfNode[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: AdfNode[] = [];
  let i = 0;
  const isBlockStart = (l: string) => /^(```|#{1,6}\s|[-*]\s|\d+\.\s|>)/.test(l);

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Any ``` line opens a fence (isBlockStart agrees), so a non-word info
    // string like ```c++ or ```ts title can't fall through and stall the loop.
    // The language is the info string's first token; the rest (a title) is dropped.
    const fence = line.match(/^```(.*)$/);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++; // closing fence
      const lang = fence[1].trim().split(/\s+/)[0];
      const attrs = lang ? { attrs: { language: lang } } : {};
      blocks.push({ type: "codeBlock", ...attrs, content: [{ type: "text", text: code.join("\n") }] });
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({ type: "heading", attrs: { level: heading[1].length }, content: parseInline(heading[2]) });
      i++;
      continue;
    }

    // A run of `>` lines is one quote; its text, prefix stripped, is parsed as
    // markdown in its own right.
    if (line.startsWith(">")) {
      const quoted: string[] = [];
      // Past MAX_QUOTE_DEPTH every remaining `>` prefix is stripped at once, so
      // a line of thousands of `>` is one pass, not one re-parse per level.
      const strip = quoteDepth + 1 >= MAX_QUOTE_DEPTH ? /^(?:> ?)+/ : /^> ?/;
      while (i < lines.length && lines[i].startsWith(">")) quoted.push(lines[i++].replace(strip, ""));
      blocks.push({
        type: "blockquote",
        content: quoteContent(blocksFromMarkdown(quoted.join("\n"), quoteDepth + 1)),
      });
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: AdfNode[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(listItem(lines[i].replace(/^[-*]\s+/, "")));
        i++;
      }
      blocks.push({ type: "bulletList", content: items });
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: AdfNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(listItem(lines[i].replace(/^\d+\.\s+/, "")));
        i++;
      }
      blocks.push({ type: "orderedList", attrs: { order: 1 }, content: items });
      continue;
    }

    // Paragraph: the current line (always consumed, so the loop can't stall),
    // plus any following non-blank lines that don't start a new block.
    const para: string[] = [lines[i++]];
    while (i < lines.length && lines[i].trim() !== "" && !isBlockStart(lines[i])) para.push(lines[i++]);
    blocks.push({ type: "paragraph", content: parseInline(para.join(" ")) });
  }
  return blocks;
}

/**
 * What ADF lets a blockquote hold: paragraphs, lists and code blocks — not a
 * heading or another quote, and Jira rejects the whole comment over one. So a
 * heading becomes a paragraph of its text, and a nested quote is flattened
 * into this one.
 */
function quoteContent(blocks: AdfNode[]): AdfNode[] {
  return blocks.flatMap((b) =>
    b.type === "heading"
      ? [{ type: "paragraph", content: b.content ?? [] }]
      : b.type === "blockquote"
        ? (b.content ?? [])
        : [b],
  );
}

function listItem(text: string): AdfNode {
  return { type: "listItem", content: [{ type: "paragraph", content: parseInline(text) }] };
}

/**
 * A Jira mention in markdown: Jira's own text form, `[~accountid:<id>]`. The
 * harness writes the bot's (`botMention` on a Jira run, #639), so a "comment
 * `@<bot> approve`" line names the bot as Jira knows it.
 */
const MENTION = /\[~accountid:([A-Za-z0-9:_-]+)\]/;

function mentionNode(accountId: string): AdfNode {
  return { type: "mention", attrs: { id: accountId } };
}

/** Whether `node` holds a mention anywhere. */
export function hasMention(node: AdfNode | AdfDoc): boolean {
  return node.type === "mention" || (node.content ?? []).some(hasMention);
}

/**
 * `doc` with each mention of an account not in `allowed` turned back into its
 * text token. A mention notifies the account, so the bot may mention only
 * itself (#639): a token for anyone else in the agent's output, from an
 * injected ticket or not, stays plain text.
 */
export function restrictMentions(doc: AdfDoc, allowed: ReadonlySet<string>): AdfDoc {
  const visit = (node: AdfNode): AdfNode => {
    if (node.type === "mention") {
      const id = String(node.attrs?.id ?? "");
      return allowed.has(id) ? node : { type: "text", text: `[~accountid:${id}]` };
    }
    return node.content ? { ...node, content: node.content.map(visit) } : node;
  };
  return { ...doc, content: doc.content.map(visit) };
}

const INLINE_PATTERNS: Array<{ re: RegExp; kind: "code" | "link" | "strong" | "em" | "mention" }> = [
  { re: /`([^`]+)`/g, kind: "code" },
  { re: new RegExp(MENTION.source, "g"), kind: "mention" },
  // A link's text holds no bracket and its URL no bracket, parenthesis or
  // space, so each character is read by at most one candidate opener and the
  // search stays linear on a run of `[` or `](`.
  { re: /\[([^[\]]+)\]\(([^()[\]\s]+)\)/g, kind: "link" },
  { re: /\*\*([^*]+)\*\*/g, kind: "strong" },
  { re: /\*([^*]+)\*/g, kind: "em" },
  { re: /(?<![\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/gu, kind: "em" },
];

/**
 * Most characters of markdown converted to ADF. Jira refuses a comment over
 * 32,767 characters anyway; the cap keeps the conversion's work bounded
 * whatever the agent wrote, and longer text is cut with a marker.
 */
export const MAX_ADF_MARKDOWN_CHARS = 32_000;

let inlineMatchesForTests = 0;
/** Test seam: how many inline-pattern matches the parser has examined since the last reset. */
export function inlineMatchesExaminedForTests(reset = false): number {
  const n = inlineMatchesForTests;
  if (reset) inlineMatchesForTests = 0;
  return n;
}

/**
 * Inline markdown → ADF text nodes, in one left-to-right pass over `text`.
 *
 * The code spans are found once for the whole text (a sorted list, searched by
 * bisection), and each pattern's next match is searched from the current
 * position and reused until the position passes it, so every pattern reads
 * the text about once however many spans or markers it holds.
 */
function parseInline(text: string, marks: AdfMark[] = []): AdfNode[] {
  if (text === "") return [];
  const nodes: AdfNode[] = [];
  // A code span binds tighter than emphasis (CommonMark): a bold or italic
  // marker inside one is literal, so `_Run \`foo_\` now_` keeps its code span.
  const codeStarts: number[] = [];
  const codeEnds: number[] = [];
  for (const c of text.matchAll(/`[^`]+`/g)) {
    codeStarts.push(c.index);
    codeEnds.push(c.index + c[0].length);
  }
  const inCode = (i: number): boolean => {
    let lo = 0;
    let hi = codeStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (codeStarts[mid] > i) hi = mid - 1;
      else if (codeEnds[mid] <= i) lo = mid + 1;
      else return true;
    }
    return false;
  };

  /** Each pattern's next usable match at or after the last search position; null = none left. */
  const next: Array<RegExpExecArray | null | undefined> = INLINE_PATTERNS.map(() => undefined);
  const search = (k: number, from: number): RegExpExecArray | null => {
    const cached = next[k];
    if (cached === null) return null;
    if (cached !== undefined && cached.index >= from) return cached;
    const { re, kind } = INLINE_PATTERNS[k];
    const all = new RegExp(re.source, re.flags);
    all.lastIndex = from;
    for (let m = all.exec(text); m !== null; m = all.exec(text)) {
      inlineMatchesForTests++;
      if (kind === "code" || kind === "link") return (next[k] = m);
      // A mention in a code span is handled with the span (below).
      if (kind === "mention") {
        if (!inCode(m.index)) return (next[k] = m);
        continue;
      }
      // The closing marker is what follows the content (`*`, `**` or `_`).
      const closes = m.index + m[0].indexOf(m[1]) + m[1].length;
      if (!inCode(m.index) && !inCode(closes)) return (next[k] = m);
    }
    return (next[k] = null);
  };

  let pos = 0;
  while (pos < text.length) {
    let best: { match: RegExpExecArray; kind: string } | null = null;
    INLINE_PATTERNS.forEach(({ kind }, k) => {
      const m = search(k, pos);
      if (m && (best === null || m.index < best.match.index)) best = { match: m, kind };
    });
    if (!best) break;
    const { match: m, kind } = best as { match: RegExpExecArray; kind: string };
    if (m.index > pos) nodes.push(textNode(text.slice(pos, m.index), marks));
    if (kind === "code") {
      // ADF lets `code` combine only with `link`: Jira refuses the whole comment
      // (400 INVALID_INPUT) for a code span inside bold or italic, so it keeps
      // only a link it sits in.
      const codeMarks = [...marks.filter((mk) => mk.type === "link"), { type: "code" }];
      // A command written with its mention (`` `[~accountid:…] approve` ``):
      // code shows its text literally, so the mention comes out of the span as
      // a real mention and the rest stays code.
      const lead = new RegExp(`^${MENTION.source}\\s*`).exec(m[1]);
      if (lead) {
        nodes.push(mentionNode(lead[1]));
        const rest = m[1].slice(lead[0].length);
        if (rest) nodes.push(textNode(" ", marks), textNode(rest, codeMarks));
      } else {
        nodes.push(textNode(m[1], codeMarks));
      }
    } else if (kind === "mention") {
      nodes.push(mentionNode(m[1]));
    } else if (kind === "link") {
      // Only a web link becomes a link mark; any other scheme (`javascript:`,
      // `data:`, a relative path) keeps its markdown as plain text.
      if (isWebHref(m[2])) nodes.push(...parseInline(m[1], [...marks, { type: "link", attrs: { href: m[2] } }]));
      else nodes.push(textNode(m[0], marks));
    } else {
      nodes.push(...parseInline(m[1], [...marks, { type: kind }]));
    }
    pos = m.index + m[0].length;
  }
  if (pos < text.length) nodes.push(textNode(text.slice(pos), marks));
  return nodes;
}

/** An absolute `http:` / `https:` URL. */
function isWebHref(href: string): boolean {
  try {
    const url = new URL(href.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function textNode(text: string, marks: AdfMark[]): AdfNode {
  return marks.length ? { type: "text", text, marks } : { type: "text", text };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
