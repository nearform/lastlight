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

  it("leaves an unterminated quote and $VARS as written (no expansion)", () => {
    expect(parseDotEnv(`A="open\nB=$HOME/x\nC="a\\nb"`)).toEqual({ A: '"open', B: "$HOME/x", C: "a\\nb" });
  });
});
