import { useEffect, useState } from "react";
import { api, type JiraHealth, UnauthorizedError } from "../api";
import { jiraHealthWarnings } from "../lib/jira-health";

/** How often the strip re-reads the counts while the page is visible. */
const POLL_MS = 120_000;

/**
 * Warnings-only strip for the two Jira credential failures that would
 * otherwise look like Jira going quiet (#501 plan §11): webhook deliveries
 * rejected for a bad signature, and the runtime token rejected. Renders
 * nothing when Jira is off, healthy, or the lookup fails — like
 * {@link UpdateBanner}, it is a nudge, not a status page.
 */
export function JiraHealthBanner() {
  const [health, setHealth] = useState<JiraHealth | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (document.hidden) return;
      api
        .jiraHealth()
        .then((h) => {
          if (!cancelled) setHealth(h);
        })
        .catch((err) => {
          // A transient lookup failure isn't worth a strip of its own.
          if (err instanceof UnauthorizedError) return;
        });
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (!health) return null;
  const warnings = jiraHealthWarnings(health, (iso) => new Date(iso).toLocaleString());
  if (warnings.length === 0) return null;

  return (
    <>
      {warnings.map((w) => (
        <div
          key={w.severity}
          className={
            w.severity === "error"
              ? "flex items-center gap-2 px-4 py-1.5 text-xs bg-error/10 text-error border-b border-error/30"
              : "flex items-center gap-2 px-4 py-1.5 text-xs bg-warning/15 text-warning-content border-b border-warning/30"
          }
        >
          <span className="text-strong">{w.text}</span>
          <span className="ml-auto text-muted">{w.fix}</span>
        </div>
      ))}
    </>
  );
}
