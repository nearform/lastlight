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
