import { useCallback, useEffect, useState } from "react";
import { api, type McpServerStatus } from "../api";
import { mcpLoginHint } from "../lib/mcp-login-hint";
import { safeAuthorizationUrl } from "../lib/session-auth";

/**
 * Config → Connections: the MCP servers the operator's `pi.mcp.servers`
 * configures, and — for an OAuth server — whether the instance is signed in.
 *
 * Connect / Reconnect asks the server to start a sign-in and opens the
 * authorization URL in a new tab; the authorization server sends that tab back
 * to the instance's public callback, which completes it. A provider that
 * refuses a non-loopback redirect (Fling) fails here; the failure then points
 * at `lastlight mcp login <server>`, whose loopback listener it accepts
 * (`lib/mcp-login-hint.ts`). The pane polls while a
 * sign-in is pending, so it flips to "signed in" on its own. Disconnect forgets
 * the instance's tokens. Outcomes render inline, as everywhere in this
 * dashboard (no toast).
 */

function expiry(s: McpServerStatus): string {
  if (!s.expiresAt) return "";
  const mins = Math.round((Date.parse(s.expiresAt) - Date.now()) / 60_000);
  const when = mins <= 0 ? "expired" : mins < 120 ? `in ${mins}m` : `in ${Math.round(mins / 60)}h`;
  return s.refreshable ? `${when} · refreshes` : when;
}

function StateBadge({ s }: { s: McpServerStatus }) {
  const [text, tone] = !s.enabled
    ? ["disabled", "bg-base-300 text-muted"]
    : s.auth !== "oauth"
      ? [s.auth === "env" ? "static secret" : "no auth", "bg-base-300 text-strong"]
      : s.signedIn
        ? ["signed in", "bg-success/20 text-success"]
        : s.signInPending
          ? ["sign-in pending", "bg-warning/20 text-warning"]
          : ["not signed in", "bg-error/20 text-error"];
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${tone}`}>{text}</span>;
}

export function McpConnectionsPane() {
  const [servers, setServers] = useState<McpServerStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    api.mcpServers()
      .then((r) => { setServers(r.servers); setError(null); })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(load, [load]);

  // While a sign-in waits for its browser tab, poll so the pane notices the callback.
  const pending = servers?.some((s) => s.signInPending) ?? false;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => { if (!document.hidden) load(); }, 3000);
    return () => clearInterval(t);
  }, [pending, load]);

  const say = (name: string, text: string) => setNotice((n) => ({ ...n, [name]: text }));

  const connect = async (name: string) => {
    // Open the tab inside the click, or the browser blocks it as a popup. It
    // starts same-origin (about:blank), so cut its link back to this tab
    // before it loads the third-party authorization server.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setBusy(name);
    try {
      const out = await api.mcpLogin(name);
      const authorizationUrl = out.signedIn ? null : safeAuthorizationUrl(out.authorizationUrl);
      if (out.signedIn) {
        tab?.close();
        say(name, "Signed in with the stored refresh token — no browser step needed.");
      } else if (!authorizationUrl) {
        tab?.close();
        say(name, "The server's sign-in address is not an https URL, so it was not opened.");
      } else if (tab) {
        tab.location.href = authorizationUrl;
        say(name, "Finish signing in in the new tab. Sign in with a service account: every run that uses this server acts as it.");
      } else {
        say(name, `Your browser blocked the new tab. Open this URL to sign in: ${authorizationUrl}`);
      }
    } catch (err) {
      tab?.close();
      const message = err instanceof Error ? err.message : String(err);
      const hint = mcpLoginHint(name, message);
      say(name, hint ? `${message} ${hint}` : message);
    } finally {
      setBusy(null);
      load();
    }
  };

  const disconnect = async (name: string) => {
    setBusy(name);
    try {
      const out = await api.mcpLogout(name);
      say(name, out.removed ? "Signed out." : "Was not signed in.");
    } catch (err) {
      say(name, err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      load();
    }
  };

  if (error) return <div className="rounded border border-error/30 bg-error/10 p-3 text-sm text-error">{error}</div>;
  if (!servers) return <div className="text-sm text-muted">Loading connections…</div>;
  if (servers.length === 0) {
    return (
      <div className="rounded border border-hairline ll-surface p-3 text-sm text-strong">
        No MCP servers are configured. Add them under <code className="text-xs">pi.mcp.servers</code> in the overlay{" "}
        <code className="text-xs">config.yaml</code>.
      </div>
    );
  }
  return (
    <div className="overflow-auto">
      <p className="text-xs text-muted mb-3">
        MCP servers the agent's turns may use. An OAuth server is signed in once, here or with{" "}
        <code className="text-xs">lastlight mcp login &lt;server&gt;</code>; the instance keeps and refreshes the
        token, and a turn only ever receives a current access token.
      </p>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-muted border-b border-hairline">
            <th className="py-1.5 pr-4 font-medium">Server</th>
            <th className="py-1.5 pr-4 font-medium">Where</th>
            <th className="py-1.5 pr-4 font-medium">State</th>
            <th className="py-1.5 pr-4 font-medium">Token expires</th>
            <th className="py-1.5 font-medium" />
          </tr>
        </thead>
        <tbody>
          {servers.map((s) => (
            <tr key={s.name} className="border-b border-hairline align-top">
              <td className="py-1.5 pr-4 font-mono text-base-content">{s.name}</td>
              <td className="py-1.5 pr-4 text-strong break-all">{s.transport === "http" ? s.url : "stdio"}</td>
              <td className="py-1.5 pr-4">
                <StateBadge s={s} />
                {s.lastError && <div className="mt-1 text-error">{s.lastError}</div>}
                {notice[s.name] && <div className="mt-1 text-strong">{notice[s.name]}</div>}
              </td>
              <td className="py-1.5 pr-4 text-strong">{expiry(s)}</td>
              <td className="py-1.5 whitespace-nowrap">
                {s.auth === "oauth" && s.enabled && (
                  <div className="flex gap-1">
                    <button
                      disabled={busy === s.name}
                      onClick={() => void connect(s.name)}
                      className="px-2 py-1 rounded text-xs font-medium bg-primary text-primary-content disabled:opacity-50"
                    >
                      {s.signedIn ? "Reconnect" : "Connect"}
                    </button>
                    {s.signedIn && (
                      <button
                        disabled={busy === s.name}
                        onClick={() => void disconnect(s.name)}
                        className="px-2 py-1 rounded text-xs font-medium hover:bg-base-300 text-strong disabled:opacity-50"
                      >
                        Disconnect
                      </button>
                    )}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
