import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  adfToMarkdown,
  hasMention,
  inlineMatchesExaminedForTests,
  markdownToAdf,
  MAX_ADF_MARKDOWN_CHARS,
  restrictMentions,
  type AdfDoc,
} from "#src/engine/jira/adf.js";

// Real ADF captured from the nearform-test board (bodies only, mention values
// anonymized). See scratchpad/jira-notes.md for the capture provenance.
const samples = JSON.parse(
  readFileSync(resolve("tests/engine/jira/fixtures/adf-samples.json"), "utf-8"),
) as { description: AdfDoc; comment_formatted: AdfDoc; comment_mention: AdfDoc };

describe("adfToMarkdown", () => {
  it("renders a full description with headings, lists, blockquote, code and inline marks", () => {
    const expected = [
      "# Heading one",
      "",
      "## Heading two",
      "",
      "A paragraph with **bold**, *italic*, `inline code`, and a [link](https://example.com).",
      "",
      "- bullet one",
      "- bullet two",
      "",
      "1. first",
      "2. second",
      "",
      "> a blockquote",
      "",
      "```js",
      "const x = 1;",
      "```",
    ].join("\n");
    expect(adfToMarkdown(samples.description)).toBe(expected);
  });

  it("renders an inlineCard smart link as its url (not dropped)", () => {
    // The real comment has a bare/smart link stored as an inlineCard node — the
    // case guidemode's text extractor silently loses.
    const md = adfToMarkdown(samples.comment_formatted);
    expect(md).toContain("https://nearform.com");
    expect(md).toContain("**comment**");
  });

  it("renders a mention node as its display text", () => {
    expect(adfToMarkdown(samples.comment_mention)).toContain("@Last Light");
  });

  it("returns empty string for an empty or missing doc", () => {
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown({ type: "doc", version: 1, content: [] })).toBe("");
  });
});

describe("markdownToAdf", () => {
  it("wraps a bare paragraph", () => {
    expect(markdownToAdf("Hello world")).toEqual({
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
    });
  });

  it("marks bold, italic, inline code and links", () => {
    expect(markdownToAdf("a **b** *c* `d` [e](https://x.io)").content[0]).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "a " },
        { type: "text", text: "b", marks: [{ type: "strong" }] },
        { type: "text", text: " " },
        { type: "text", text: "c", marks: [{ type: "em" }] },
        { type: "text", text: " " },
        { type: "text", text: "d", marks: [{ type: "code" }] },
        { type: "text", text: " " },
        { type: "text", text: "e", marks: [{ type: "link", attrs: { href: "https://x.io" } }] },
      ],
    });
  });

  it("builds headings, bullet and ordered lists, and fenced code", () => {
    const doc = markdownToAdf("## Title\n\n- a\n- b\n\n1. one\n2. two\n\n```js\nconst x = 1;\n```");
    expect(doc.content.map((b) => b.type)).toEqual([
      "heading",
      "bulletList",
      "orderedList",
      "codeBlock",
    ]);
    expect(doc.content[0]).toEqual({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Title" }] });
    expect(doc.content[3]).toEqual({
      type: "codeBlock",
      attrs: { language: "js" },
      content: [{ type: "text", text: "const x = 1;" }],
    });
  });

  it("handles a fence with a non-word info string without hanging", () => {
    // Regression: `/^```(\w*)\s*$/` rejected these and the loop spun forever.
    expect(markdownToAdf("```c++\nint x;\n```").content).toEqual([
      { type: "codeBlock", attrs: { language: "c++" }, content: [{ type: "text", text: "int x;" }] },
    ]);
  });

  it("uses the first token of a fence info string as the language", () => {
    expect(markdownToAdf("```ts title=foo\nx\n```").content[0]).toEqual({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [{ type: "text", text: "x" }],
    });
  });

  it("builds a blockquote from a run of > lines, with paragraphs and lists inside", () => {
    const doc = markdownToAdf("Before\n> first **line**\n> same paragraph\n>\n> - a\n> - b\nAfter");
    expect(doc.content.map((b) => b.type)).toEqual(["paragraph", "blockquote", "paragraph"]);
    expect(doc.content[1]).toEqual({
      type: "blockquote",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "first " },
            { type: "text", text: "line", marks: [{ type: "strong" }] },
            { type: "text", text: " same paragraph" },
          ],
        },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "b" }] }] },
          ],
        },
      ],
    });
  });

  it("keeps a blockquote to what ADF allows in one: a heading becomes a paragraph, a nested quote is flattened", () => {
    // Jira rejects the whole comment over a heading or a quote inside a quote.
    expect(markdownToAdf("> ## Title\n> > nested").content).toEqual([
      {
        type: "blockquote",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Title" }] },
          { type: "paragraph", content: [{ type: "text", text: "nested" }] },
        ],
      },
    ]);
  });

  it("does not treat underscores inside a word as emphasis", () => {
    const para = markdownToAdf("call some_snake_case()").content[0];
    expect(para).toEqual({ type: "paragraph", content: [{ type: "text", text: "call some_snake_case()" }] });
  });

  it("takes _underscores_ around words as italic, as CommonMark does (the reply gate's note)", () => {
    const para = markdownToAdf("_Just reply to this thread — no need to @mention me._ Then _done_.").content[0];
    expect(para).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "Just reply to this thread — no need to @mention me.", marks: [{ type: "em" }] },
        { type: "text", text: " Then " },
        { type: "text", text: "done", marks: [{ type: "em" }] },
        { type: "text", text: "." },
      ],
    });
  });

  it.each([
    ["a dunder name", "see __init__ and __main__"],
    ["snake_case on both sides", "a_b and c_d"],
    ["a URL", "open https://x.io/a_b_c/d_e"],
    ["a lone underscore", "x _ y _ z"],
    ["an underscore opening on a space", "_ not this_"],
  ])("leaves underscores alone in %s", (_name, text) => {
    expect(markdownToAdf(text).content[0]).toEqual({ type: "paragraph", content: [{ type: "text", text }] });
  });

  it.each([
    ["italic", "_Say `we're done` now._"],
    ["bold", "**Say `we're done` now.**"],
  ])("gives a code span inside %s the code mark alone, which is all Jira allows beside it (the reply gate's note)", (_name, md) => {
    const para = markdownToAdf(md).content[0] as { content: Array<{ text: string; marks?: unknown[] }> };
    expect(para.content.find((n) => n.text === "we're done")?.marks).toEqual([{ type: "code" }]);
  });

  it("keeps a link on a code span inside it", () => {
    const para = markdownToAdf("[`x`](https://x.io)").content[0];
    expect(para).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "https://x.io" } }, { type: "code" }] }],
    });
  });

  it("lets a code span win over emphasis whose marker falls inside it, as CommonMark does", () => {
    const para = markdownToAdf("_Run `foo_` now_").content[0] as { content: Array<{ text: string; marks?: unknown[] }> };
    // The code span stays whole; nothing outside it is cut by a marker inside it.
    expect(para.content.find((n) => n.text === "foo_")?.marks).toEqual([{ type: "code" }]);
    expect(para.content.map((n) => n.text).join("")).toBe("_Run foo_ now_");
  });

  it("still italicises around a code span when both markers are outside it", () => {
    const para = markdownToAdf("*Run `foo` now*").content[0];
    expect(para).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "Run ", marks: [{ type: "em" }] },
        { type: "text", text: "foo", marks: [{ type: "code" }] },
        { type: "text", text: " now", marks: [{ type: "em" }] },
      ],
    });
  });

  it("leaves underscores in a code span alone", () => {
    const para = markdownToAdf("run `_x_` now").content[0];
    expect(para).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "run " },
        { type: "text", text: "_x_", marks: [{ type: "code" }] },
        { type: "text", text: " now" },
      ],
    });
  });
});

describe("markdown → ADF → markdown round-trips", () => {
  it("preserves a representative mix of constructs", () => {
    const md = [
      "## Title",
      "",
      "A line with **bold**, *italic*, `code`, and a [link](https://x.io).",
      "",
      "- a",
      "- b",
      "",
      "1. one",
      "2. two",
      "",
      "```js",
      "const x = 1;",
      "```",
      "",
      "> a quoted line",
    ].join("\n");
    expect(adfToMarkdown(markdownToAdf(md))).toBe(md);
  });
});

describe("markdownToAdf link schemes", () => {
  const marks = (md: string) =>
    JSON.stringify(markdownToAdf(md)).match(/"type":"link","attrs":\{"href":"[^"]*"\}/g) ?? [];

  it("emits a link mark for http and https", () => {
    expect(marks("[a](https://x.example/p) and [b](http://y.example)")).toHaveLength(2);
  });

  it.each(["javascript:alert(1)", "data:text/html,hi", "/relative", "ftp://x.example", "mailto:a@b.c"])(
    "keeps a %s link as plain text",
    (href) => {
      const md = `see [here](${href}) now`;
      expect(marks(md)).toEqual([]);
      const text = (markdownToAdf(md).content[0] as { content: { text: string }[] }).content.map((n) => n.text).join("");
      expect(text).toBe(md);
    },
  );
});


describe("markdownToAdf: bounded work", () => {
  it("examines each inline match about once, however many code spans hold markers", () => {
    const spans = 2_000;
    inlineMatchesExaminedForTests(true);
    const doc = markdownToAdf("`*a*` `_b_` ".repeat(spans));
    const para = doc.content[0];
    expect(para.content!.filter((n) => n.marks?.some((m) => m.type === "code"))).toHaveLength(2 * spans);
    // Old parser: every level re-tested every emphasis match, about spans² of them.
    expect(inlineMatchesExaminedForTests()).toBeLessThan(20 * spans);
  });

  it("parses a run of link openers without a link", () => {
    inlineMatchesExaminedForTests(true);
    const doc = markdownToAdf("[a](".repeat(5_000));
    expect(doc.content[0].content).toEqual([{ type: "text", text: "[a](".repeat(5_000) }]);
  });

  it("cuts markdown longer than the cap", () => {
    const doc = markdownToAdf("x".repeat(MAX_ADF_MARKDOWN_CHARS + 10_000));
    const text = JSON.stringify(doc);
    expect(text.length).toBeLessThan(MAX_ADF_MARKDOWN_CHARS + 1_000);
    expect(text).toContain("truncated");
  });

  it("reads deep `>` nesting as one quote level past the depth cap", () => {
    const doc = markdownToAdf(`${">".repeat(10_000)} deep`);
    expect(doc.content[0].type).toBe("blockquote");
    expect(JSON.stringify(doc)).toContain("deep");
  });
});

describe("markdown → ADF: Jira mentions (#639)", () => {
  const para = (md: string) => markdownToAdf(md).content[0];

  it("turns a command written with its mention into a real mention, then the rest as code", () => {
    expect(para("Comment `[~accountid:712020:abc-123] approve` to go on.")).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "Comment " },
        { type: "mention", attrs: { id: "712020:abc-123" } },
        { type: "text", text: " " },
        { type: "text", text: "approve", marks: [{ type: "code" }] },
        { type: "text", text: " to go on." },
      ],
    });
  });

  it("turns a mention in plain text, or alone in a code span, into a mention", () => {
    expect(para("Ask [~accountid:5b10ac8d] to build it.")).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { id: "5b10ac8d" } }, { type: "text", text: " to build it." }],
    });
    expect(para("`[~accountid:5b10ac8d]`")).toEqual({ type: "paragraph", content: [{ type: "mention", attrs: { id: "5b10ac8d" } }] });
  });

  it("leaves a code span without a leading mention, and anything that isn't a mention token, as it was", () => {
    expect(para("`@last-light approve`")).toEqual({ type: "paragraph", content: [{ type: "text", text: "@last-light approve", marks: [{ type: "code" }] }] });
    expect(para("`approve [~accountid:x]`")).toEqual({ type: "paragraph", content: [{ type: "text", text: "approve [~accountid:x]", marks: [{ type: "code" }] }] });
    expect(para("[~accountid:]")).toEqual({ type: "paragraph", content: [{ type: "text", text: "[~accountid:]" }] });
  });

  it("reads a mention back as its display text, or the account when it has none", () => {
    expect(adfToMarkdown(markdownToAdf("Ask [~accountid:5b10ac8d]."))).toBe("Ask @5b10ac8d.");
  });
});

describe("restrictMentions (#639)", () => {
  it("keeps a mention of an allowed account and turns any other back into its token", () => {
    const doc = markdownToAdf("Ask [~accountid:bot-1], not [~accountid:ceo-9]. `[~accountid:ceo-9] approve`");
    expect(hasMention(doc)).toBe(true);
    const out = restrictMentions(doc, new Set(["bot-1"]));
    expect(out.content[0].content).toEqual([
      { type: "text", text: "Ask " },
      { type: "mention", attrs: { id: "bot-1" } },
      { type: "text", text: ", not " },
      { type: "text", text: "[~accountid:ceo-9]" },
      { type: "text", text: ". " },
      { type: "text", text: "[~accountid:ceo-9]" },
      { type: "text", text: " " },
      { type: "text", text: "approve", marks: [{ type: "code" }] },
    ]);
    expect(hasMention(restrictMentions(doc, new Set()))).toBe(false);
  });

  it("reaches mentions inside lists and quotes, and leaves a doc without one as it was", () => {
    const doc = markdownToAdf("- ask [~accountid:x]\n\n> and [~accountid:y]");
    expect(hasMention(restrictMentions(doc, new Set()))).toBe(false);
    const plain = markdownToAdf("No mentions here.");
    expect(hasMention(plain)).toBe(false);
    expect(restrictMentions(plain, new Set())).toEqual(plain);
  });
});
