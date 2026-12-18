import { describe, it, expect } from "vitest";
import { browserCommand } from "../src/open-browser.js";

/**
 * `openBrowser` opens URLs a remote server built (an MCP authorization URL, a
 * provider's login URL), so it must never go through a shell — a `&` in the
 * URL would run a command under `cmd.exe /c start` — and must refuse anything
 * but http(s).
 */

const hostile = "https://auth.example.com/authorize?a=1&calc.exe&b=|whoami^x";

describe("browserCommand", () => {
  it("opens with a shell-free program per platform, the URL one argv entry", () => {
    const url = "https://auth.example.com/authorize?client_id=x&state=y";
    expect(browserCommand(url, "darwin")).toEqual({ cmd: "open", args: [url] });
    expect(browserCommand(url, "linux")).toEqual({ cmd: "xdg-open", args: [url] });
    expect(browserCommand(url, "win32")).toEqual({ cmd: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] });
  });

  it("never names a shell or cmd.exe's `start` builtin on Windows, even for a URL full of shell metacharacters", () => {
    const c = browserCommand(hostile, "win32")!;
    expect(c.cmd).toBe("rundll32.exe");
    expect(c.cmd).not.toMatch(/^(start|cmd(\.exe)?)$/i);
    // the whole URL stays one argument: nothing split off it
    expect(c.args).toHaveLength(2);
    expect(c.args[1]).toBe(new URL(hostile).href);
  });

  it("refuses anything but an absolute http(s) URL, on every platform", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(browserCommand("file:///etc/passwd", platform)).toBeUndefined();
      expect(browserCommand("javascript:alert(1)", platform)).toBeUndefined();
      expect(browserCommand("calc.exe", platform)).toBeUndefined();
      expect(browserCommand("\\\\evil\\share\\x.exe", platform)).toBeUndefined();
      expect(browserCommand("", platform)).toBeUndefined();
      expect(browserCommand("http://127.0.0.1:8644/admin/", platform)).toBeDefined();
    }
  });

  it("passes the parser's normalised form, so spaces and quotes are percent-encoded", () => {
    expect(browserCommand('https://a.example/x?q=a b"c', "linux")!.args[0]).toBe("https://a.example/x?q=a%20b%22c");
  });
});
