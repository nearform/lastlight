/**
 * Terminal-safe text. Every string the CLI prints that it did not write itself
 * — from the server, GitHub, Slack, Jira, an MCP authorization server or a
 * repository — goes through {@link stripControl} first, so it can't move the
 * cursor, clear the screen, retitle the window, set the clipboard (OSC 52) or
 * forge a link (OSC 8). The CLI's own chalk styling is added AFTER, to the
 * cleaned text.
 *
 * Choke points: `handle()` / `apiRequestStatus()` in cli.ts clean every API
 * response ({@link sanitizeDeep}), `followSSE` cleans every stream event, and
 * the few local sources (an OAuth redirect, files in a `.lastlight/` layer)
 * call these helpers where they print.
 */

/**
 * ESC sequences (CSI, OSC, DCS/SOS/PM/APC strings and two-character escapes)
 * and their single-byte C1 forms. A string sequence runs to its terminator, or
 * to the end of the text when it has none.
 */
const ESCAPE_SEQUENCE =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]?|\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)?|[ -/]*[0-~]?)|\x9b[0-?]*[ -/]*[@-~]?|\x9d[^\x07\x1b\x9c]*(?:\x07|\x9c)?|[\x90\x98\x9e\x9f][^\x1b\x9c]*(?:\x1b\\|\x9c)?/g;

/** Every other C0 control except `\t` and `\n`, DEL, and the C1 range. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** `s` with every escape sequence and control character removed, except `\n` and `\t`. */
export function stripControl(s: string): string {
  return s.replace(ESCAPE_SEQUENCE, "").replace(CONTROL, "");
}

/**
 * A copy of `value` with {@link stripControl} applied to every string in it,
 * object keys included. Numbers, booleans and null pass through.
 */
export function sanitizeDeep<T>(value: T): T {
  return clean(value) as T;
}

function clean(value: unknown): unknown {
  if (typeof value === "string") return stripControl(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[stripControl(k)] = clean(v);
    return out;
  }
  return value;
}
