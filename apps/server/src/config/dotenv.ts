/**
 * `.env` text → its variables, read the way production reads the file (#636):
 * the compose `env_file` and the entrypoint's `set -a; . .env` are what load
 * it on a deployment, so a process that reads `.env` itself (a script run
 * directly, `lastlight-workflows check`, the eval harness) must agree with
 * them, or a value works on the server and breaks in a direct run.
 *
 * - Blank lines and lines starting with `#` are skipped; an `export ` prefix
 *   is dropped.
 * - The value is read as the shell reads a word: quoted and unquoted parts
 *   join (`"a"b` is `ab`); `'…'` is literal; in `"…"` a backslash escapes
 *   `"`, `\`, `$` and `` ` `` and is kept before anything else; outside quotes
 *   it escapes the next character.
 * - Unquoted whitespace followed by `#` starts a comment, as in the shell:
 *   `URL=https://x   # note` is `https://x`, while `a#b` keeps its `#`.
 *   Other whitespace inside an unquoted value is kept, as compose keeps it
 *   (the shell would refuse the line).
 * - Nothing is expanded: unlike the shell, `$VAR` stays as written.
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
  let i = value.length - value.trimStart().length;
  // `KEY= # note`: a comment where the value would start.
  if (i > 0 && value[i] === "#") return "";
  let out = "";
  while (i < value.length) {
    const c = value[i];
    if (c === "'" || c === '"') {
      const end = closingQuote(value, i);
      // An unterminated quote is just a character.
      if (end === -1) {
        out += c;
        i++;
        continue;
      }
      const inside = value.slice(i + 1, end);
      out += c === "'" ? inside : inside.replace(/\\(["\\$`])/g, "$1");
      i = end + 1;
    } else if (c === "\\" && i + 1 < value.length) {
      out += value[i + 1];
      i += 2;
    } else if (/\s/.test(c)) {
      const rest = value.slice(i).trimStart();
      if (rest === "" || rest[0] === "#") break;
      out += value.slice(i, value.length - rest.length);
      i = value.length - rest.length;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The index of the quote closing the one at `open`, or -1; in `"…"` a backslash escapes the next character. */
function closingQuote(value: string, open: number): number {
  const quote = value[open];
  for (let i = open + 1; i < value.length; i++) {
    if (quote === '"' && value[i] === "\\") i++;
    else if (value[i] === quote) return i;
  }
  return -1;
}
