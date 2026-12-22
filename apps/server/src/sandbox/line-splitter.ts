/**
 * Newline splitter for a sandbox's stdout (the agent's JSONL event stream, or
 * a command's output). The bytes are sandbox-controlled, so a line is capped:
 * past `maxLineChars` with no newline, the kept prefix is emitted with
 * {@link TRUNCATED_LINE_MARKER} and the rest of that line is dropped up to its
 * newline. The pending buffer therefore never exceeds the cap, and each chunk
 * is scanned once (the search never rescans the held prefix).
 *
 * A truncated JSONL record no longer parses, so the event parser drops it
 * like any other malformed line.
 */

/** Default cap on one line: 1 MiB of characters. */
export const MAX_SANDBOX_LINE_CHARS = 1024 * 1024;

export const TRUNCATED_LINE_MARKER = " …[line truncated]";

export interface LineSplitter {
  push(chunk: string): void;
  /** Emit a trailing unterminated line (stream end). */
  flush(): void;
}

export function createLineSplitter(
  onLine: (line: string) => void,
  opts?: { maxLineChars?: number },
): LineSplitter {
  const max = opts?.maxLineChars ?? MAX_SANDBOX_LINE_CHARS;
  let buf = "";
  /** Set once the current line was truncated: discard up to its newline. */
  let dropping = false;

  const emit = (line: string) => {
    if (line.length === 0) return;
    try {
      onLine(line);
    } catch {
      /* a listener error must not end the stream */
    }
  };
  /** Take `piece` onto the held line, truncating at the cap. */
  const append = (piece: string) => {
    if (dropping) return;
    if (buf.length + piece.length > max) {
      emit(buf + piece.slice(0, max - buf.length) + TRUNCATED_LINE_MARKER);
      buf = "";
      dropping = true;
    } else {
      buf += piece;
    }
  };

  return {
    push(chunk) {
      let start = 0;
      let nl: number;
      while ((nl = chunk.indexOf("\n", start)) >= 0) {
        append(chunk.slice(start, nl));
        if (!dropping) emit(buf);
        buf = "";
        dropping = false;
        start = nl + 1;
      }
      append(chunk.slice(start));
    },
    flush() {
      if (!dropping) emit(buf);
      buf = "";
      dropping = false;
    },
  };
}
