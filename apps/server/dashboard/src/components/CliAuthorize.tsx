import { useState } from "react";
import { auth } from "../api";
import { cliCallbackUrl } from "../lib/session-auth";

/**
 * Shown after the user is authenticated when the dashboard was opened by
 * `lastlight login` (a loopback `cli_callback` was present in the URL). It
 * hands a session to the local CLI by redirecting the browser to the loopback
 * callback with `?code=&state=`: a one-time code (bound to the CLI's `state`)
 * the CLI redeems by POST, so the token itself never rides a URL.
 *
 * The callback host is validated as loopback by App.tsx before we ever get
 * here, so we only redirect to 127.0.0.1 / localhost. We still require explicit
 * user consent (Authorize) so a logged-in session can't be silently siphoned.
 */
export function CliAuthorize({
  callback,
  state,
  onCancel,
  onAuthorized,
}: {
  callback: string;
  state: string;
  onCancel: () => void;
  /** Clear the stashed CLI-login handoff once we've handed the token back, so
   *  returning to /admin in the same tab doesn't re-show this screen (the
   *  sessionStorage entry survives the navigation to the loopback callback). */
  onAuthorized: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let host = callback;
  try {
    host = new URL(callback).host;
  } catch {
    /* shown as-is */
  }

  const authorize = async () => {
    setWorking(true);
    setError(null);
    try {
      // ALWAYS mint a fresh token for the CLI rather than recycling whatever is
      // in localStorage — that stored token may be days old and near (or past)
      // expiry, which previously handed the CLI a dead-on-arrival credential.
      // The refresh route is authed, so send the current token when we have one;
      // when auth is disabled it returns an open-access token regardless.
      const existing = auth.getToken();
      const res = await fetch("/admin/api/token/refresh", {
        method: "POST",
        headers: existing ? { Authorization: `Bearer ${existing}` } : {},
      });
      const token = res.ok ? (((await res.json()) as { token?: string }).token ?? null) : null;
      if (!token) {
        setError("Could not mint a fresh token to hand to the CLI.");
        setWorking(false);
        return;
      }
      const codeRes = await fetch("/admin/api/auth/login-code", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ nonce: state }),
      });
      const code = codeRes.ok ? (((await codeRes.json()) as { code?: string }).code ?? null) : null;
      if (!code) {
        setError("Could not create a login code to hand to the CLI.");
        setWorking(false);
        return;
      }
      // Consume the one-shot handoff BEFORE navigating away: the sessionStorage
      // stash survives the round-trip to the loopback callback and back, so
      // without this, returning to /admin re-hydrates it and traps the tab on
      // this authorize screen.
      onAuthorized();
      window.location.href = cliCallbackUrl(callback, code, state);
    } catch (e) {
      setError((e as Error).message);
      setWorking(false);
    }
  };

  return (
    <div className="h-full flex items-center justify-center p-6">
      <div className="card bg-base-200 border border-hairline rounded-panel shadow-pop w-full max-w-md">
        <div className="card-body">
          <h2 className="card-title">Authorize CLI login</h2>
          <p className="text-sm text-strong">
            A command-line tool on this machine (<code className="text-xs">{host}</code>) is
            requesting access to this Last Light instance. Authorizing sends it a session token
            valid for 12 hours, which the CLI renews while you use it, for up to 30 days from
            when you signed in here.
          </p>
          {error && <div className="alert alert-error text-sm">{error}</div>}
          <div className="card-actions justify-end mt-2">
            <button className="btn btn-ghost" onClick={onCancel} disabled={working}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={authorize} disabled={working}>
              {working ? "Authorizing…" : "Authorize"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
