/**
 * `.env` text → its variables, read the way production reads the file (#636):
 * the compose `env_file` and the entrypoint's `set -a; . .env` are what load
 * it on a deployment, so a process that reads `.env` itself (a script run
 * directly, `lastlight-workflows check`, the eval harness) must agree with
 * them, or a value works on the server and breaks in a direct run.
 *
 * - Blank lines and lines starting with `#` are skipped; an `export ` prefix
 *   is dropped.
 * - A quoted value (`"…"` or `'…'`) is taken as written between its quotes,
 *   `#` included; anything after the closing quote (a comment) is dropped.
 * - An unquoted value ends at a `#` that follows whitespace, as in the shell:
 *   `URL=https://x   # note` is `https://x`, while `a#b` keeps its `#`.
 * - Values are not expanded (`$VAR`, `\n` stay as written).
 */
export function parseDotEnv(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trimStart() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    vars[body.slice(0, eq).trim()] = parseValue(body.slice(eq + 1));
  }
  return vars;
}

/** One value, as it follows the `=`. */
function parseValue(value: string): string {
  const v = value.trimStart();
  const quote = v[0];
  if (quote === '"' || quote === "'") {
    const close = v.indexOf(quote, 1);
    if (close !== -1) return v.slice(1, close);
  }
  // Searched on the value as given, so `KEY= # note` is empty but `KEY=#x` is `#x`.
  const comment = value.search(/\s#/);
  return (comment === -1 ? value : value.slice(0, comment)).trim();
}
