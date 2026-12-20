import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * `lastlight oauth` prints text an OAuth or token server sent (device codes,
 * verification URLs, prompts, progress and refresh errors). None of it may
 * reach the terminal with an escape sequence or control character in it.
 */

const ESC = "\x1b]0;owned\x07\x1b[2J\x9b31m";
const prompts: string[] = [];
let failLogin = false;

vi.mock("node:readline", () => ({
  createInterface: () => ({
    question: (q: string, cb: (a: string) => void) => {
      prompts.push(q);
      cb("1");
    },
    close: () => {},
  }),
}));
vi.mock("../src/open-browser.js", () => ({ openBrowser: () => {} }));

const provider = {
  id: "evil",
  name: "Evil",
  login: async (cb: any) => {
    if (failLogin) throw new Error(`invalid_grant: denied${ESC}`);
    cb.onAuth({ url: `https://auth.example/${ESC}`, instructions: `do this${ESC}` });
    cb.onDeviceCode({ verificationUri: `https://dev.example/${ESC}`, userCode: `AB${ESC}CD` });
    await cb.onPrompt({ message: `Paste${ESC}`, placeholder: `code${ESC}` });
    await cb.onSelect({ message: `Pick${ESC}`, options: [{ id: "a", label: `A${ESC}` }] });
    cb.onProgress(`working${ESC}`);
    return { access: "x", refresh: "y", expires: Date.now() + 60_000 };
  },
};

vi.mock("lastlight-shared", () => ({
  getOAuthProvider: () => provider,
  getOAuthProviders: () => [provider],
  loadAuthMap: () => ({}),
  saveAuthMap: () => {},
  resolveAuthFile: () => "/tmp/auth.json",
  resolveOAuthApiKey: async () => {
    throw new Error(`refresh failed${ESC}`);
  },
}));

import { oauth } from "../src/oauth-cli.js";

/** Escape/control characters other than the CLI's own chalk SGR colours. */
function hostile(s: string): boolean {
  // eslint-disable-next-line no-control-regex
  const withoutSgr = s.replace(/\x1b\[[0-9;]*m/g, "");
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(withoutSgr) || withoutSgr.includes("2J");
}

describe("lastlight oauth: provider text is printed without terminal control sequences", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    prompts.length = 0;
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  });
  afterEach(() => {
    failLogin = false;
    vi.restoreAllMocks();
  });

  it("login: URLs, codes, instructions, prompts, options and progress", async () => {
    await oauth(["login", "evil"], {});
    const all = [...out, ...prompts];
    expect(all.join("\n")).toContain("AB");
    expect(all.join("\n")).toContain("working");
    for (const line of all) expect(hostile(line), JSON.stringify(line)).toBe(false);
  });

  it("login: a failed login's error text, printed here (exit 1) rather than thrown to the top-level handler", async () => {
    failLogin = true;
    await expect(oauth(["login", "evil"], {})).resolves.toBeUndefined();
    expect(out.join("\n")).toContain("invalid_grant: denied");
    for (const line of out) expect(hostile(line), JSON.stringify(line)).toBe(false);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("test: a refresh error's text", async () => {
    await oauth(["test", "evil"], {});
    expect(out.join("\n")).toContain("refresh failed");
    for (const line of out) expect(hostile(line), JSON.stringify(line)).toBe(false);
  });
});
