/**
 * Presentation helpers for the `lastlight` CLI — plain tables, relative ages,
 * status coloring, and a dependency-free SSE follower. All human formatting is
 * skipped when the caller passes `--json` (the command prints raw JSON itself).
 */
import chalk from "chalk";
import { sanitizeDeep, stripControl } from "./terminal-safe.js";

/** Render an array of records as an aligned text table. */
export function table(
  rows: Array<Record<string, string>>,
  columns: Array<{ key: string; header: string }>,
): string {
  if (rows.length === 0) return chalk.dim("(none)");
  const widths = columns.map((col) =>
    Math.max(col.header.length, ...rows.map((r) => stripAnsi(r[col.key] ?? "").length)),
  );
  const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - stripAnsi(s).length));
  const headerLine = columns.map((c, i) => chalk.bold(pad(c.header, widths[i]))).join("  ");
  const body = rows.map((r) =>
    columns.map((c, i) => pad(r[c.key] ?? "", widths[i])).join("  "),
  );
  return [headerLine, ...body].join("\n");
}

const ANSI = /\[[0-9;]*m/g;
function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/** "3m ago" / "2h ago" / "5d ago" from an ISO timestamp or unix-seconds number. */
export function age(input: string | number | null | undefined): string {
  if (input === null || input === undefined || input === "") return "";
  const ms = typeof input === "number" ? input * 1000 : Date.parse(input);
  if (Number.isNaN(ms)) return String(input);
  const diff = Date.now() - ms;
  const sec = Math.round(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

/** Color a workflow-run / execution status string. */
export function colorStatus(status: string | null | undefined): string {
  const s = (status ?? "").toLowerCase();
  switch (s) {
    case "succeeded":
    case "success":
    case "approved":
      return chalk.green(status!);
    case "failed":
    case "error":
    case "rejected":
      return chalk.red(status!);
    case "running":
    case "paused":
    case "pending":
      return chalk.yellow(status!);
    case "cancelled":
      return chalk.dim(status!);
    default:
      return status ?? "";
  }
}

/** ✓ / ✗ for a boolean-ish success value (`…` while still in flight). */
export function checkmark(success: boolean | undefined): string {
  if (success === undefined) return chalk.yellow("…");
  return success ? chalk.green("✓") : chalk.red("✗");
}

/**
 * The mark for an `executions` row, where two `stop_reason`s mean NEITHER pass
 * nor fail and must not be rendered as one:
 *
 *  - `skipped` — cascade-skipped by an upstream failure/gate. Stored
 *    `success = 0` so it re-evaluates on resume, but it never ran.
 *  - `condition_not_met` — a generic-loop `until_bash` exit check that ran
 *    fine and came back RED. Stored `success = 1` because the CHECK
 *    succeeded; the loop simply isn't finished. A green ✓ would read as
 *    "the gate passed", which is the opposite of what happened.
 */
export function execMark(success: boolean | undefined, stopReason?: string): string {
  if (stopReason === "skipped") return chalk.dim("⊘");
  if (stopReason === "condition_not_met") return chalk.dim("↻");
  return checkmark(success);
}

/**
 * Follow a server-sent-events endpoint, invoking `onEvent` for each `data:`
 * payload until the stream closes or the process is interrupted. Uses the
 * global `fetch` ReadableStream — no EventSource polyfill or extra dependency.
 * The token goes in the `Authorization` header — never the URL, where a
 * proxy's access log would keep it.
 */
export async function followSSE(
  url: string,
  token: string,
  onEvent: (data: string) => void,
): Promise<void> {
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(new URL(url), { headers });
  if (!res.ok || !res.body) {
    throw new Error(`stream failed: ${res.status} ${res.statusText}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE frames are separated by a blank line; each frame may have multiple
    // `data:` lines that concatenate into one payload.
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) onEvent(terminalSafeEvent(data));
    }
  }
}

/**
 * An SSE payload with every control character and escape sequence removed —
 * inside a JSON payload's strings too, where an escaped `\u001b` would only
 * become a real ESC once the caller parses it.
 */
export function terminalSafeEvent(data: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return stripControl(data);
  }
  return JSON.stringify(sanitizeDeep(parsed));
}

/**
 * What `/health` said, for `lastlight status`. A 503 with `status: "degraded"`
 * is the server's storage guard: the server answered, but its state directory
 * cannot be written, so it is not starting new work. Anything else that is not
 * a 2xx (or no answer at all) is unreachable.
 */
export type ServerHealth = { kind: "healthy" } | { kind: "degraded"; since?: string } | { kind: "unreachable" };

export function serverHealth(res: { ok: boolean; status: number } | null, body: unknown): ServerHealth {
  if (!res) return { kind: "unreachable" };
  if (res.ok) return { kind: "healthy" };
  const b = body as { status?: unknown; since?: unknown } | null;
  if (res.status === 503 && b?.status === "degraded") {
    return typeof b.since === "string" ? { kind: "degraded", since: b.since } : { kind: "degraded" };
  }
  return { kind: "unreachable" };
}

export function renderServerHealth(h: ServerHealth): string {
  if (h.kind === "healthy") return chalk.green("healthy");
  if (h.kind === "unreachable") return chalk.red("unreachable");
  return chalk.yellow(`degraded: state storage not writable${h.since ? ` (since ${age(h.since)})` : ""}, no new work starts`);
}

/**
 * What `/admin/api/auth-required` said, for `lastlight status`. Newer servers
 * report `mode`: `on` (a login method is set), `refuse` (none is set, so the
 * API answers every request with an error) or `disabled`
 * (`LASTLIGHT_AUTH_DISABLED=true`, the API is open). An older server sends only
 * `required`, which then decides between `on` and `disabled`.
 */
export type AuthStatus =
  | { mode: "on"; methods: string[] }
  | { mode: "refuse"; error?: string }
  | { mode: "disabled" };

export function authStatus(body: unknown): AuthStatus | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { required?: unknown; mode?: unknown; error?: unknown; password?: unknown; slackOAuth?: unknown; githubOAuth?: unknown };
  const mode = b.mode === "on" || b.mode === "refuse" || b.mode === "disabled"
    ? b.mode
    : b.required === true ? "on" : "disabled";
  if (mode === "refuse") return typeof b.error === "string" ? { mode, error: b.error } : { mode };
  if (mode === "disabled") return { mode };
  const oauth = [b.slackOAuth === true ? "slack" : null, b.githubOAuth === true ? "github" : null].filter((m): m is string => m !== null);
  // Older servers send no `password` flag; with no OAuth either, a password is
  // the only login that could make auth required.
  const password = b.password === true || (b.password === undefined && oauth.length === 0);
  return { mode, methods: [...(password ? ["password"] : []), ...oauth] };
}

export function renderAuthStatus(a: AuthStatus): string {
  if (a.mode === "on") return `${chalk.green("on")} ${chalk.dim(`(${a.methods.join(", ") || "login required"})`)}`;
  if (a.mode === "refuse") {
    return chalk.red("refusing all requests — no login method set") +
      chalk.dim(" (set ADMIN_PASSWORD or Slack/GitHub OAuth on the server)");
  }
  return chalk.yellow("disabled — API open to anyone who can reach it (LASTLIGHT_AUTH_DISABLED=true)");
}
