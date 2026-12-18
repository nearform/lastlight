/**
 * Open a URL in the operator's browser, never through a shell.
 *
 * The URL is not always ours: `lastlight mcp login` opens an authorization
 * URL a remote MCP server's authorization server built, and `lastlight oauth
 * login` one a model provider built. Through a shell (`cmd.exe /c start …` on
 * Windows) a `&`, `|` or `^` in it would run commands on the operator's
 * machine, so every platform spawns a program with the URL as one argv entry,
 * and anything but an absolute http(s) URL is refused before that.
 */
import { spawn } from "node:child_process";

export interface BrowserCommand {
  cmd: string;
  args: string[];
}

/**
 * The program and argv that open `url` on `platform`, or undefined when `url`
 * is not an absolute http(s) URL (nothing is opened then).
 */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): BrowserCommand | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  // The normalised form: percent-encodes spaces, quotes and the like, so the
  // argv entry is exactly the URL the parser accepted.
  const href = parsed.href;
  if (platform === "darwin") return { cmd: "open", args: [href] };
  // rundll32 hands the URL to the registered protocol handler with no
  // cmd.exe in between (`start` is a cmd.exe builtin, so it needs a shell).
  if (platform === "win32") return { cmd: "rundll32.exe", args: ["url.dll,FileProtocolHandler", href] };
  return { cmd: "xdg-open", args: [href] };
}

/** Best-effort: open `url` in a browser. Callers print the URL too. */
export function openBrowser(url: string): void {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(command.cmd, command.args, { stdio: "ignore", detached: true, shell: false });
    child.on("error", () => {
      /* no opener installed — the URL is printed */
    });
    child.unref();
  } catch {
    /* best-effort — the URL is printed */
  }
}
