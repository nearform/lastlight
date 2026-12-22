import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  htmlToText,
  extractTitle,
  scanStats,
  EXTRACT_MAX_INPUT_CHARS,
} from "../../../src/extensions/web-search/extract.js";

describe("htmlToText", () => {
  test("strips script, style, noscript, iframe, and comments", () => {
    const html = `
      <!-- secret -->
      <html><head><title>T</title>
      <style>body{color:red}</style>
      <script>alert(1)</script>
      </head><body>
      <p>Hello <b>world</b>.</p>
      <noscript>fallback</noscript>
      <iframe src="bad">payload</iframe>
      <p>Bye.</p>
      </body></html>
    `;
    const text = htmlToText(html);
    assert.ok(text.includes("Hello world."));
    assert.ok(text.includes("Bye."));
    assert.ok(!text.includes("alert(1)"));
    assert.ok(!text.includes("color:red"));
    assert.ok(!text.includes("fallback"));
    assert.ok(!text.includes("payload"));
    assert.ok(!text.includes("secret"));
  });

  test("decodes named, decimal, and hex entities", () => {
    const html = "<p>A &amp; B &#9786; &#x2603; &nbsp; &mdash;</p>";
    const text = htmlToText(html);
    assert.ok(text.includes("A & B"));
    assert.ok(text.includes("☺"));
    assert.ok(text.includes("☃"));
    assert.ok(text.includes("—"));
  });

  test("collapses whitespace and inserts newlines at block boundaries", () => {
    const html = "<div><p>One</p><p>Two</p></div><p>Three</p>";
    const text = htmlToText(html);
    const lines = text.split("\n").filter(Boolean);
    assert.deepEqual(lines, ["One", "Two", "Three"]);
  });

  test("byte cap truncates large output", () => {
    const html = `<p>${"abc ".repeat(10_000)}</p>`;
    const out = htmlToText(html, 100);
    assert.ok(new TextEncoder().encode(out).byteLength <= 100);
  });

  test("inline tags are dropped without inserting whitespace", () => {
    const text = htmlToText("<p>foo<b>bar</b>baz</p>");
    assert.equal(text, "foobarbaz");
  });
});

describe("extractTitle", () => {
  test("returns the title element content, decoded", () => {
    assert.equal(extractTitle("<title>Hello &amp; World</title>"), "Hello & World");
  });
  test("returns undefined when missing or empty", () => {
    assert.equal(extractTitle("<html></html>"), undefined);
    assert.equal(extractTitle("<title>   </title>"), undefined);
  });
});

describe("linear scanning of hostile pages", () => {
  const N = 50_000;
  /** Run `fn` and return how many input positions its searches examined. */
  function examined(fn: () => void): number {
    scanStats.examined = 0;
    fn();
    return scanStats.examined;
  }

  const cases: Array<[string, string, string]> = [
    ["unterminated comments", "<p>kept</p>" + "<!--".repeat(N), "kept"],
    ["unterminated scripts", "<p>kept</p>" + "<script>".repeat(N), "kept"],
    ["unclosed tags", "<p>kept</p>" + "<a".repeat(N), "kept\n" + "<a".repeat(N)],
    ["closers with no end", "<p>kept</p><script>" + "</script ".repeat(N), "kept"],
  ];
  for (const [label, html, expected] of cases) {
    test(`${label}: correct result, each position examined a bounded number of times`, () => {
      let text = "";
      const n = examined(() => {
        text = htmlToText(html);
      });
      assert.equal(text, expected);
      assert.ok(n <= 4 * html.length, `examined ${n} positions for ${html.length} chars`);
    });
  }

  test("extractTitle: many unclosed titles, examined linearly", () => {
    const html = "<title".repeat(N) + "<title>x" + "<title>".repeat(N);
    let title: string | undefined = "unset";
    const n = examined(() => {
      title = extractTitle(html);
    });
    assert.equal(title, undefined);
    assert.ok(n <= 4 * html.length, `examined ${n} positions for ${html.length} chars`);
  });

  test("input past the cap is ignored", () => {
    const html = "<p>a</p>" + " ".repeat(EXTRACT_MAX_INPUT_CHARS) + "<p>tail</p>";
    assert.equal(htmlToText(html), "a");
  });

  test("keeps behaviour for tag-like text and mixed-case elements", () => {
    // `<b` runs to the next `>`, as the old regex read it too.
    assert.equal(htmlToText("<p>1 < 2 and a<b</p>"), "1 < 2 and a");
    assert.equal(htmlToText("<P>x</P><SCRIPT>bad()</SCRIPT >y"), "x\ny");
    assert.equal(htmlToText("<a_b>t"), "<a_b>t");
    assert.equal(extractTitle("<TITLE lang=en>Hi</TITLE>"), "Hi");
  });
});
