import { useEffect, useState } from "react";
import { api, type ConfigBundle, type OverridesBundle, type OverlayAsset, type ManagedRepos } from "../api";
import { RepoApprovalPanel } from "./RepoApprovalPanel";
import { McpConnectionsPane } from "./McpConnectionsPane";

type Pane = "default" | "overlay" | "merged" | "sources" | "overrides" | "repos" | "connections";

const PANE_LABELS: Record<Pane, string> = {
  default: "Default",
  overlay: "Overlay",
  merged: "Merged",
  sources: "Sources",
  overrides: "Overrides",
  repos: "Managed repos",
  connections: "Connections",
};

/** The one JSON renderer for every config view — shared with the per-repo pane. */
export function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

const TYPE_ORDER: OverlayAsset["type"][] = ["cron", "prompt", "skill", "agent-context"];

function OverridesPane({ data }: { data: OverridesBundle | null }) {
  if (!data) return <div className="text-sm text-muted">Loading overrides…</div>;
  if (data.overrides.length === 0) {
    return (
      <div className="rounded border border-hairline ll-surface p-3 text-sm text-strong">
        No overlay overrides active.{" "}
        {data.overlayDir ? (
          <>Fork a built-in with <code className="text-xs">lastlight fork &lt;name&gt;</code>.</>
        ) : (
          <>No deployment overlay is configured.</>
        )}
      </div>
    );
  }
  const sorted = [...data.overrides].sort(
    (a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.name.localeCompare(b.name),
  );
  return (
    <div className="overflow-auto">
      {data.overlayDir && (
        <p className="text-xs text-muted mb-3">
          Overlay: <code className="text-xs">{data.overlayDir}</code>
        </p>
      )}
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-muted border-b border-hairline">
            <th className="py-1.5 pr-4 font-medium">Asset</th>
            <th className="py-1.5 pr-4 font-medium">Type</th>
            <th className="py-1.5 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((a) => (
            <tr key={`${a.type}:${a.name}`} className="border-b border-hairline">
              <td className="py-1.5 pr-4 font-mono text-base-content">{a.name}</td>
              <td className="py-1.5 pr-4 text-strong">{a.type}</td>
              <td className="py-1.5">
                <span
                  className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${
                    a.shadowsDefault
                      ? "bg-warning/20 text-warning"
                      : "bg-success/20 text-success"
                  }`}
                >
                  {a.shadowsDefault ? "shadows default" : "added"}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ManagedReposPane({
  data,
  onChange,
}: {
  data: ManagedRepos | null;
  onChange: (next: ManagedRepos) => void;
}) {
  if (!data) return <div className="text-sm text-muted">Loading managed repos…</div>;
  return (
    <div className="overflow-auto space-y-3">
      <div className="rounded border border-hairline ll-surface p-3 text-sm text-strong">
        Events are gated to the <strong>effective</strong> list below. Source:{" "}
        <span className="font-medium text-base-content">
          {data.source === "installation"
            ? "GitHub App installations (no repo approved — tracking the App grant across every account)"
            : data.stored
              ? "the approved list below (set from the dashboard)"
              : "the approved list below (overlay managedRepos / requireRepoApproval)"}
        </span>
        .{" "}
        {data.refreshedAt && (
          <>Installation list refreshed <code className="text-xs">{new Date(data.refreshedAt).toLocaleString()}</code>.</>
        )}
      </div>
      {/* A GitHub App is installed per ACCOUNT, and each installation mints its
          own tokens — so an owner with no installation can't be acted on at all.
          Surfaced here because the alternative is finding out from a 422 in the
          middle of a run. */}
      <div className="rounded border border-hairline ll-surface p-3">
        <div className="text-sm font-medium text-base-content mb-2">App installations</div>
        {data.installations.length === 0 ? (
          <div className="text-sm text-warning">
            The GitHub App has no installations — install it on an account before it can act.
          </div>
        ) : (
          <ul className="text-xs font-mono grid gap-1">
            {data.installations.map((i) => (
              <li
                key={i.id}
                className="rounded border border-hairline px-2 py-1 text-base-content flex gap-2 items-center"
              >
                {/* Deep link to the install's own settings page — where the repo
                    grant, suspension and uninstall live. That page is the next
                    click from every question this pane raises. */}
                {i.htmlUrl ? (
                  <a
                    href={i.htmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-primary hover:underline"
                    title={`Manage this installation on GitHub (#${i.id})`}
                  >
                    {i.account} ↗
                  </a>
                ) : (
                  <span className="font-medium">{i.account}</span>
                )}
                <span className="text-muted">#{i.id}</span>
                <span className="text-muted">
                  {i.repoCount} repo{i.repoCount === 1 ? "" : "s"} · {i.repositorySelection}
                </span>
                {i.suspended && <span className="text-warning">suspended</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
      {data.uninstalledOwners.length > 0 && (
        <div className="rounded border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
          The App is not installed on{" "}
          <strong>{data.uninstalledOwners.join(", ")}</strong> — every run against{" "}
          {data.uninstalledOwners.length === 1 ? "that owner" : "those owners"} will fail to mint
          a token.{" "}
          <a href={data.appInstallUrl} target="_blank" rel="noreferrer" className="underline">
            Install it there ↗
          </a>{" "}
          or drop them from <code className="text-xs">managedRepos</code>.
        </div>
      )}
      {data.effective.length === 0 ? (
        <div className="rounded border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
          {data.requireApproval ? (
            <>No repo is approved and approval is required — the bot will respond to nothing. Approve repos below.</>
          ) : (
            <>No managed repos — the bot will respond to nothing. Wait for installation discovery, or approve repos below.</>
          )}
        </div>
      ) : (
        <ul className="text-xs font-mono grid gap-1">
          {data.effective.map((r) => (
            <li key={r} className="rounded border border-hairline px-2 py-1 text-base-content">{r}</li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted">
        {data.configured.length} configured · {data.installation.length} accessible across{" "}
        {data.installations.length} installation{data.installations.length === 1 ? "" : "s"}
      </p>
      <RepoApprovalPanel data={data} onChange={onChange} />
    </div>
  );
}

export function ConfigPage() {
  const [config, setConfig] = useState<ConfigBundle | null>(null);
  const [overrides, setOverrides] = useState<OverridesBundle | null>(null);
  const [repos, setRepos] = useState<ManagedRepos | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pane, setPane] = useState<Pane>("merged");

  useEffect(() => {
    let cancelled = false;
    api.config()
      .then((c) => { if (!cancelled) setConfig(c); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    api.overrides()
      .then((o) => { if (!cancelled) setOverrides(o); })
      .catch(() => { /* non-fatal — the Overrides pane shows its own loading state */ });
    api.managedRepos()
      .then((r) => { if (!cancelled) setRepos(r); })
      .catch(() => { /* non-fatal — the Managed repos pane shows its own loading state */ });
    return () => { cancelled = true; };
  }, []);

  const value = config && pane !== "overrides" && pane !== "repos" && pane !== "connections" ? config[pane] : null;

  return (
    <div className="flex flex-col flex-1 overflow-hidden bg-base-100">
      <div className="border-b border-hairline px-4 py-3">
        <h2 className="text-sm font-semibold text-base-content">Configuration</h2>
        <p className="text-xs text-muted mt-1">
          Read-only startup config. Secrets are omitted; changes require a harness restart.
          The Sources pane shows each value's provenance (default / overlay / env); the
          Overrides pane lists assets the deployment overlay forks; the Managed repos pane
          shows which repos events are gated to, where that list comes from, and every
          account the GitHub App is installed on, and is the one place here you can change
          something live: which repos are approved, and whether approval is required. The
          Connections pane lists the MCP servers turns may use and signs the instance in to
          the OAuth ones.
        </p>
      </div>
      <div className="flex flex-wrap gap-1 shrink-0 border-b border-hairline bg-base-200/60 px-4 py-2">
        {(["default", "overlay", "merged", "sources", "overrides", "repos", "connections"] as const).map((id) => (
          <button
            key={id}
            onClick={() => setPane(id)}
            className={`px-3 py-1.5 rounded text-xs font-medium ${pane === id ? "bg-primary text-primary-content" : "hover:bg-base-300 text-strong"}`}
          >
            {PANE_LABELS[id]}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-auto p-4">
        {error ? (
          <div className="rounded border border-error/30 bg-error/10 p-3 text-sm text-error">{error}</div>
        ) : pane === "overrides" ? (
          <OverridesPane data={overrides} />
        ) : pane === "repos" ? (
          <ManagedReposPane data={repos} onChange={setRepos} />
        ) : pane === "connections" ? (
          <McpConnectionsPane />
        ) : !config ? (
          <div className="text-sm text-muted">Loading configuration…</div>
        ) : value === null ? (
          <div className="rounded border border-hairline ll-surface p-3 text-sm text-strong">
            No overlay config is active.
          </div>
        ) : (
          <pre className="whitespace-pre-wrap rounded border border-hairline ll-surface p-4 text-xs leading-relaxed text-base-content overflow-auto">
            {pretty(value)}
          </pre>
        )}
      </div>
    </div>
  );
}
