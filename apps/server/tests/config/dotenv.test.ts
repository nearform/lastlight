/** `.env` parsing (#636): as the shell and compose read the file on a deployment. */
import { describe, expect, it } from "vitest";
import { parseDotEnv } from "#src/config/dotenv.js";

describe("parseDotEnv", () => {
  it("drops an inline comment after an unquoted value, as the shell does", () => {
    expect(parseDotEnv("JIRA_SITE_URL=https://acme.atlassian.net   # no trailing slash")).toEqual({
      JIRA_SITE_URL: "https://acme.atlassian.net",
    });
    expect(parseDotEnv("A=x\t# tab before it")).toEqual({ A: "x" });
  });

  it("keeps a # that no whitespace precedes: part of the value", () => {
    expect(parseDotEnv("PASSWORD=a#b\nURL=https://x/docs#setup\nSTARTS=#x")).toEqual({
      PASSWORD: "a#b",
      URL: "https://x/docs#setup",
      STARTS: "#x",
    });
  });

  it("takes a quoted value as written, # included, and drops what follows the closing quote", () => {
    expect(parseDotEnv(`A="quoted # kept"  # comment\nB='single # kept'\nC=" spaced "`)).toEqual({
      A: "quoted # kept",
      B: "single # kept",
      C: " spaced ",
    });
  });

  it("drops an export prefix, and skips blank lines, comment lines and lines with no key", () => {
    expect(parseDotEnv("# a comment\n\nexport TOKEN=abc\n=nokey\njunk\n  # indented comment")).toEqual({ TOKEN: "abc" });
  });

  it("reads an empty value, a comment-only value, an = inside the value, and CRLF lines", () => {
    expect(parseDotEnv("EMPTY=\nNOTE= # only a comment\nPAIR=x=y\r\nWIN=crlf\r\n")).toEqual({
      EMPTY: "",
      NOTE: "",
      PAIR: "x=y",
      WIN: "crlf",
    });
  });

  it("reads a value as the shell reads a word: escapes, and quoted parts joined to what's beside them", () => {
    const lines = [
      String.raw`ESCAPED="foo\"bar"`,
      String.raw`JSON="{\"x\":1}"`,
      String.raw`BACKSLASH="back\\slash"`,
      String.raw`DOLLAR="p\$x"`,
      String.raw`KEPT="keep\n"`,
      `JOINED="a"b`,
      `HASH_AFTER_QUOTE="abc"#def`,
      `MID=x"y"`,
      `SINGLES='it''s'`,
      String.raw`UNQUOTED_ESCAPE=a\ b`,
    ].join("\n");
    expect(parseDotEnv(lines)).toEqual({
      ESCAPED: 'foo"bar',
      JSON: '{"x":1}',
      BACKSLASH: "back\\slash",
      DOLLAR: "p$x",
      KEPT: "keep\\n",
      JOINED: "ab",
      HASH_AFTER_QUOTE: "abc#def",
      MID: "xy",
      SINGLES: "its",
      UNQUOTED_ESCAPE: "a b",
    });
  });

  it("keeps the spaces inside an unquoted value, as compose does", () => {
    expect(parseDotEnv("GREETING=hello there  # note")).toEqual({ GREETING: "hello there" });
  });

  it("leaves an unterminated quote and $VARS as written (no expansion)", () => {
    expect(parseDotEnv(`A="open\nB=$HOME/x\nC="a\\nb"`)).toEqual({ A: '"open', B: "$HOME/x", C: "a\\nb" });
  });
});
