/**
 * agentic-pi's GitHub tools run git against agent-writable checkouts too (the
 * in-process backends run them in the harness process). agentic-pi cannot
 * import core, so it carries its own copy of the safe `-c` prefix; this pins
 * the copy to the original so a flag added here is added there.
 */
import { describe, expect, it } from "vitest";
import { GIT_SAFE_ARGS } from "agentic-pi/dist/extensions/github/host-git.js";
import { HOST_GIT_SAFE_ARGS } from "#src/sandbox/host-git.js";

describe("agentic-pi's host git prefix", () => {
  it("is the same list as core's HOST_GIT_SAFE_ARGS", () => {
    expect([...GIT_SAFE_ARGS]).toEqual([...HOST_GIT_SAFE_ARGS]);
  });
});
