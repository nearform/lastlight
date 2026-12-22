import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The last step of `lastlight login`'s browser handoff. The dashboard sends
 * the loopback listener a one-time code (never the token itself); the CLI
 * redeems it at `POST /admin/api/auth/exchange` with the `state` it generated,
 * which the code was bound to. A code is good once, for 60 seconds.
 */
export async function exchangeLoginCode(
  url: string,
  code: string,
  state: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${url}/admin/api/auth/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, nonce: state }),
    });
  } catch (err) {
    throw new Error(`Could not reach ${url} to finish signing in: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new Error(
      `${url} refused the login code (${res.status}); it is good once, for a minute. ` +
        "Run `lastlight login` again (or update the instance if it predates the code handoff).",
    );
  }
  const { token } = (await res.json().catch(() => ({}))) as { token?: string };
  if (!token) throw new Error(`${url} answered the login code without a token.`);
  return token;
}

/**
 * Whether a callback's `state` is the one this CLI generated, compared in
 * constant time (over SHA-256 digests, so a length difference leaks nothing).
 */
export function sameState(got: string | null | undefined, expected: string): boolean {
  if (typeof got !== "string" || got.length === 0) return false;
  const a = crypto.createHash("sha256").update(got).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * How many callbacks with a missing or wrong `state` a loopback listener
 * answers (400) and ignores before it gives up. Any web page in the browser
 * can send GETs to 127.0.0.1, so a stray callback must not end the sign-in,
 * but an endless stream of them must not keep the listener open either.
 */
export const MAX_STRAY_CALLBACKS = 20;

export interface LoginCodeListener {
  /** `http://127.0.0.1:<port>/callback` — the `cli_callback` the dashboard redirects to. */
  callbackUrl: string;
  /** The one-time code from the first `/callback` carrying the right `state`. */
  code: Promise<string>;
  /** Stop listening and drop every connection. Idempotent. */
  close(): Promise<void>;
}

const loginPage = (title: string, message: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body><h2>${title}</h2><p>${message}</p></body></html>`;

/**
 * The loopback listener for `lastlight login`'s browser handoff. Binds
 * 127.0.0.1 on a port the OS assigns and resolves `code` with the code of the
 * first `/callback` whose `state` matches; a callback with a missing or wrong
 * state gets a 400 and is ignored, up to `maxStray` of them. Rejects after
 * `timeoutMs`.
 */
export async function listenForLoginCode(
  state: string,
  opts: { timeoutMs: number; maxStray?: number },
): Promise<LoginCodeListener> {
  const maxStray = opts.maxStray ?? MAX_STRAY_CALLBACKS;
  let stray = 0;
  let done = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // Callers await it after other steps; never let an early rejection go unhandled.
  code.catch(() => {});

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || reqUrl.pathname !== "/callback") {
      res.writeHead(404, { Connection: "close" }).end();
      return;
    }
    // `Connection: close` so the browser's keep-alive socket doesn't keep
    // Node's event loop alive after the server closes.
    const headers = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      Connection: "close",
    };
    if (done) {
      res.writeHead(409, headers).end(loginPage("Already handled", "This login already finished. Check the terminal."));
      return;
    }
    const gotCode = reqUrl.searchParams.get("code");
    if (!sameState(reqUrl.searchParams.get("state"), state) || !gotCode) {
      stray++;
      res.writeHead(400, headers).end(loginPage("Login failed", "This request does not belong to the login in progress. You can close this tab."));
      if (stray >= maxStray) {
        done = true;
        rejectCode(new Error(`gave up after ${stray} callbacks with a missing or wrong state`));
      }
      return;
    }
    done = true;
    res.writeHead(200, headers).end(loginPage("&#10003; Logged in", "You can close this tab and return to the terminal."));
    resolveCode(gotCode);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    rejectCode(new Error(`timed out waiting for browser login (${Math.round(opts.timeoutMs / 1000)}s)`));
  }, opts.timeoutMs);
  timer.unref();

  let closed: Promise<void> | undefined;
  return {
    callbackUrl: `http://127.0.0.1:${port}/callback`,
    code,
    close() {
      closed ??= new Promise<void>((resolve) => {
        clearTimeout(timer);
        if (!done) {
          done = true;
          rejectCode(new Error("login listener closed"));
        }
        server.close(() => resolve());
        // Answered requests close their own sockets (`Connection: close`) once
        // flushed; cutting them at once could truncate the page the browser is
        // reading. Anything still open after a second is dropped.
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 1_000).unref();
      });
      return closed;
    },
  };
}
