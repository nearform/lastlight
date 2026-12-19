/**
 * Skills never hardcode the bot's handle. A deployment's handle is its own
 * (`botName`, e.g. `@nearform-lastlight`), so a skill that tells the agent to
 * write `@last-light` makes it point people at a handle the router doesn't
 * match. Skills write `<botMention>` instead, and the workflows that run them
 * pass the run's `botMention` in the agent's context (or the prompt names it).
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS = fileURLToPath(new URL("../../skills", import.meta.url));

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

describe("skills and the bot's handle", () => {
  it("no skill writes @last-light", () => {
    const offenders = markdownFiles(SKILLS).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ file: file.slice(SKILLS.length + 1), line: i + 1, text: line }))
        .filter(({ text }) => text.includes("@last-light")),
    );
    expect(offenders).toEqual([]);
  });

  it("a skill that writes <botMention> says it is this deployment's handle (pr-comment's convention)", () => {
    const unexplained = markdownFiles(SKILLS)
      .filter((file) => readFileSync(file, "utf8").includes("<botMention>"))
      .filter((file) => !/`botMention`[^.]*this deployment's\s+handle/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(SKILLS.length + 1));
    expect(unexplained).toEqual([]);
  });
});
