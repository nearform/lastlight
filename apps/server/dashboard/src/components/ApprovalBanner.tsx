import { useState } from "react";
import { api, type WorkflowApproval } from "../api";
import { resumeNotice } from "../lib/resume-outcome";

interface Props {
  approvals: WorkflowApproval[];
  onResponded: () => void;
}

/**
 * In-SPA navigation to the focused approval view. Pushes `?approval=<id>` and
 * fires a synthetic popstate so App's router (which reads the param on
 * popstate) swaps to the focused view — same pattern as `openArtifact`.
 */
function openFocusedApproval(id: string) {
  const url = new URL(window.location.href);
  url.searchParams.set("approval", id);
  window.history.pushState(null, "", url.toString());
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function ApprovalItem({ approval, onResponded }: { approval: WorkflowApproval; onResponded: () => void }) {
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const respond = async (decision: "approved" | "rejected") => {
    setPending(true);
    setError(null);
    try {
      const res = await api.respondToApproval(approval.id, decision, reason || undefined);
      const note = decision === "approved" ? resumeNotice(res.resume) : null;
      if (note) {
        // Gate resolved, but the run was gone (cancelled/expired) and nothing
        // resumed. Hold the card in a resolved state showing why — rather than
        // dropping it silently as done, or leaving Approve/Reject live on a gate
        // the server has already settled.
        setNotice(note);
        return;
      }
      onResponded();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="border border-warning/40 bg-warning/5 rounded-panel p-3 flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="ll-status badge text-warning badge-sm">{approval.gate}</span>
        <span className="text-xs text-strong">{approval.summary}</span>
        {approval.artifact && (
          <button
            className="btn btn-xs btn-ghost text-primary ml-auto"
            onClick={() => openFocusedApproval(approval.id)}
            title={`Review ${approval.artifact}`}
          >
            Open focused review →
          </button>
        )}
      </div>
      {approval.messageError && <MessageNotDelivered error={approval.messageError} />}
      {notice ? (
        <span className="text-2xs text-warning">{notice}</span>
      ) : (
        <>
          <textarea
            className="textarea textarea-bordered textarea-xs w-full resize-none"
            placeholder="Optional reason…"
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={pending}
          />
          {error && <span className="text-2xs text-error">{error}</span>}
          <div className="flex gap-2">
            <button
              className="btn btn-xs btn-success"
              onClick={() => respond("approved")}
              disabled={pending}
            >
              Approve
            </button>
            <button
              className="btn btn-xs btn-error btn-outline"
              onClick={() => respond("rejected")}
              disabled={pending}
            >
              Reject
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The gate's message never reached anyone (#635): whoever the run is waiting
 * for may not know it is, so say so where the gate is shown.
 */
export function MessageNotDelivered({ error }: { error: string }) {
  return (
    <div role="alert" className="text-2xs text-error border border-error/40 bg-error/5 rounded px-2 py-1">
      <span className="font-semibold">Message not delivered.</span> Nobody may have been asked. {error}
    </div>
  );
}

export function ApprovalBanner({ approvals, onResponded }: Props) {
  if (approvals.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 mb-3">
      <div className="text-2xs font-semibold uppercase tracking-wider text-warning">
        Pending Approvals
      </div>
      {approvals.map((a) => (
        <ApprovalItem key={a.id} approval={a} onResponded={onResponded} />
      ))}
    </div>
  );
}
