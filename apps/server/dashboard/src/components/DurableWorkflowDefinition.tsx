import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import clsx from "clsx";
import type { GraphDocument, GraphNode } from "openworkflow-graph/schema";
import { api, type DurableWorkflowDetail, type TriggerInfo, type WorkflowSummary } from "../api";
import { parkPointOverlay, parkPoints, sourceUrl, workflowOf } from "../lib/run-graph";
import { DurableGraphView } from "./DurableGraphView";
import { CodeBlock } from "./timeline/CodeBlock";
import { Split, SplitPane, SplitHandle } from "./Split";
import { Tabs, TabButton } from "./Tabs";

type SidePane = "step" | "prompt" | "settings";
const SIDE_LABEL: Record<SidePane, string> = { step: "Step", prompt: "Prompt", settings: "Settings" };

interface Props {
  summary: WorkflowSummary;
  narrow: boolean;
  /** The kill switch flipped: mirror it into the list. */
  onToggled: (name: string, enabled: boolean) => void;
  /** The page's trigger list renderer, shared with the YAML view. */
  renderTriggers: (triggers: TriggerInfo[]) => React.ReactNode;
}

/**
 * A durable workflow's definition (#435 Phase 3, slice 3): the flow graph
 * extracted from the port's code (`GET /workflows/:name/graph`) with its park
 * points marked, and beside it what the YAML view used to show, fed from the
 * registry and the config view (`GET /workflows/:name/detail`): triggers, the
 * kill switch, the resolved options (models included), the policy, and the
 * selected step. The YAML tab is gone; a "source" link to the port replaces it.
 */
export function DurableWorkflowDefinition({ summary, narrow, onToggled, renderTriggers }: Props) {
  const name = summary.name;
  const [doc, setDoc] = useState<GraphDocument | null>(null);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [detail, setDetail] = useState<DurableWorkflowDetail | null>(null);
  const [enabled, setEnabled] = useState(summary.enabled);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [selected, setSelected] = useState<{ node: GraphNode; id: string } | null>(null);
  const [side, setSide] = useState<SidePane>("settings");
  const [narrowPane, setNarrowPane] = useState<"graph" | SidePane>("graph");

  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    setGraphError(null);
    setDetail(null);
    setSelected(null);
    setEnabled(summary.enabled);
    if (summary.hasGraph === false) {
      setGraphError(`No graph is committed for ${name}@${summary.version ?? "?"}. Run \`pnpm --filter lastlight-core graphs\`.`);
    } else {
      api
        .workflowGraph(name)
        .then((d) => !cancelled && setDoc(d))
        .catch((err: unknown) => !cancelled && setGraphError(err instanceof Error ? err.message : "Failed to load the graph"));
    }
    api
      .workflowDetail(name)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        setEnabled(d.enabled);
      })
      .catch(() => {
        /* the header falls back to the list entry */
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  const graph = useMemo(() => workflowOf(doc, name), [doc, name]);
  const overlay = useMemo(() => (graph ? parkPointOverlay(graph) : undefined), [graph]);
  const parks = useMemo(() => (graph ? parkPoints(graph) : []), [graph]);
  const source = summary.source ?? graph?.file;

  const handleToggle = useCallback(async () => {
    if (toggleBusy) return;
    setToggleBusy(true);
    try {
      const res = await api.toggleWorkflow(name);
      setEnabled(res.enabled);
      onToggled(res.name, res.enabled);
    } catch (err) {
      console.error("[workflows] toggle failed", err);
    } finally {
      setToggleBusy(false);
    }
  }, [name, toggleBusy, onToggled]);

  const onNodeClick = useCallback(
    (node: GraphNode, id: string) => {
      setSelected({ node, id });
      if (node.type === "step") setSide("step");
      if (narrow) setNarrowPane("step");
    },
    [narrow],
  );

  const header = (
    <div className="shrink-0 flex items-start gap-6">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="font-semibold text-base-content text-lg">{name}</span>
          {summary.version && <span className="badge badge-ghost badge-sm font-mono">v{summary.version}</span>}
          <span className="badge badge-ghost badge-sm font-mono" title="Runs on the durable engine">durable</span>
          {source && (
            <a
              className="text-2xs text-muted hover:text-base-content inline-flex items-center gap-1 font-mono"
              href={sourceUrl(source)}
              target="_blank"
              rel="noreferrer"
              title="The port's source on GitHub (main)"
            >
              source <ExternalLink className="w-3 h-3" />
            </a>
          )}
          <label
            className="ml-auto sm:ml-0 cursor-pointer flex items-center gap-2"
            title={
              enabled
                ? "Disable this workflow — every trigger source (cron, webhooks, mentions, Slack) will be blocked. Persists across restarts."
                : "Re-enable this workflow."
            }
          >
            <input type="checkbox" className="toggle toggle-sm toggle-success" checked={enabled} disabled={toggleBusy} onChange={handleToggle} />
            <span className={clsx("text-xs font-medium", enabled ? "text-success" : "text-error")}>
              {enabled ? "enabled" : "disabled"}
            </span>
          </label>
        </div>
        {summary.description && <p className="text-sm text-muted mt-1">{summary.description}</p>}
        {!enabled && (
          <p className="text-2xs text-error/80 mt-1">All triggers blocked. In-flight runs continue; new dispatches are skipped.</p>
        )}
      </div>
      {detail && detail.triggers.length > 0 && <div className="shrink-0 max-w-[55%]">{renderTriggers(detail.triggers)}</div>}
    </div>
  );

  const graphPane = graphError ? (
    <div className="m-3 p-4 text-sm text-warning border border-warning/40 bg-warning/5 rounded">{graphError}</div>
  ) : graph ? (
    <DurableGraphView
      graph={graph}
      {...(overlay ? { overlay } : {})}
      {...(selected ? { selectedId: selected.id } : {})}
      onNodeClick={onNodeClick}
      toolbar={
        <span className="font-mono">
          {graph.stats.steps} steps
          {parks.length > 0 ? ` · ${parks.length} park point${parks.length === 1 ? "" : "s"}` : " · never parks"}
        </span>
      }
    />
  ) : (
    <div className="p-4 text-xs text-faint">loading…</div>
  );

  const sideBody = (pane: SidePane) =>
    pane === "step" ? (
      <StepBox selected={selected} source={source} onClose={() => setSelected(null)} />
    ) : pane === "prompt" ? (
      <PromptBox workflow={name} node={selected?.node ?? null} />
    ) : (
      <SettingsBox detail={detail} parks={parks} />
    );

  if (narrow) {
    return (
      <div className="flex-1 min-h-0 flex flex-col p-3 gap-3">
        {header}
        <Tabs className="px-1">
          {(["graph", "step", "prompt", "settings"] as const).map((p) => (
            <TabButton key={p} active={narrowPane === p} onClick={() => setNarrowPane(p)}>
              {p === "graph" ? "Graph" : SIDE_LABEL[p]}
            </TabButton>
          ))}
        </Tabs>
        <div className="flex-1 min-h-0">{narrowPane === "graph" ? graphPane : sideBody(narrowPane)}</div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-hidden flex flex-col p-4 gap-3 min-h-0 min-w-0">
      {header}
      <div className="flex-1 min-h-0">
        <Split id="ll-wf-durable-body" panelIds={["graph", "side"]}>
          <SplitPane id="graph" defaultSize="62%" minSize="25%">
            <div className="h-full min-h-0 border border-hairline rounded bg-base-100 overflow-hidden">{graphPane}</div>
          </SplitPane>
          <SplitHandle />
          <SplitPane id="side" defaultSize="38%" minSize="20%">
            <div className="flex flex-col h-full min-h-0 border border-hairline rounded bg-base-100 overflow-hidden">
              <Tabs className="px-2">
                {(["step", "prompt", "settings"] as const).map((p) => (
                  <TabButton key={p} active={side === p} onClick={() => setSide(p)}>
                    {SIDE_LABEL[p]}
                  </TabButton>
                ))}
              </Tabs>
              <div className="flex-1 min-h-0 overflow-auto">{sideBody(side)}</div>
            </div>
          </SplitPane>
        </Split>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="wrap-break-word whitespace-pre-wrap min-w-0">{children}</dd>
    </>
  );
}

/** What the graph says about the clicked node. */
function StepBox({
  selected,
  source,
  onClose,
}: {
  selected: { node: GraphNode; id: string } | null;
  source?: string;
  onClose: () => void;
}) {
  if (!selected) {
    return <div className="h-full flex items-center justify-center text-faint text-xs p-6 text-center">click a step to inspect it</div>;
  }
  const { node } = selected;
  return (
    <div className="p-3 text-xs">
      <div className="flex items-center gap-2 mb-2">
        <span className="font-semibold text-sm font-mono break-all">{node.label}</span>
        <span className="badge badge-ghost badge-xs ml-auto">{node.kind ?? node.type}</span>
        <button className="btn btn-xs btn-ghost btn-square" onClick={onClose} title="close">
          <X className="w-4 h-4" />
        </button>
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 font-mono text-2xs">
        <Field label="type">{node.type}</Field>
        {node.kind && <Field label="kind">{node.kind}</Field>}
        {node.callee && <Field label="call">{node.callee}</Field>}
        {node.name && (
          <Field label={node.name.type === "pattern" ? "recorded as" : "step name"}>{node.name.patterns.join(", ") || node.name.text}</Field>
        )}
        {node.name?.type === "pattern" && <Field label="repeats">yes — each run records its own name; a run view groups them on this node</Field>}
        <Field label="at">
          <a className="link" href={sourceUrl(node.span.file, node.span.line)} target="_blank" rel="noreferrer">
            {node.span.file}:{node.span.line}
          </a>
          {source && node.span.file !== source && <span className="text-faint"> (helper)</span>}
        </Field>
      </dl>
    </div>
  );
}

/**
 * The prompt an agent step renders, when it follows the `prompts/<step>.md`
 * convention. The graph does not carry a step's prompt path, so a step named
 * otherwise (a fix loop's `reviewer_fix_*`, a skill-only turn) shows the
 * source link instead.
 */
function PromptBox({ workflow, node }: { workflow: string; node: GraphNode | null }) {
  const path = node?.kind === "agent" && node.name?.type === "literal" ? `prompts/${node.label}.md` : null;
  const [body, setBody] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setBody(null);
    setError(null);
    if (!path) return;
    let cancelled = false;
    api
      .workflowPrompt(workflow, path)
      .then((t) => !cancelled && setBody(t))
      .catch(() => !cancelled && setError(`No ${path}: this step's prompt is named in its source.`));
    return () => {
      cancelled = true;
    };
  }, [workflow, path]);
  if (!node) return <div className="p-6 text-center text-faint text-xs">click an agent step to read its prompt</div>;
  if (!path) return <div className="p-6 text-center text-faint text-xs">not an agent step with a literal name — see its source</div>;
  if (error) return <div className="p-4 text-xs text-muted">{error}</div>;
  if (body === null) return <div className="p-4 text-xs text-faint">loading…</div>;
  return (
    <div>
      <div className="px-3 py-1 text-2xs font-mono text-muted border-b border-hairline">{path}</div>
      <CodeBlock code={body} language="markdown" />
    </div>
  );
}

/** The registry entry and the options today's operator config resolves for a plain dispatch. */
function SettingsBox({ detail, parks }: { detail: DurableWorkflowDetail | null; parks: GraphNode[] }) {
  if (!detail) return <div className="p-4 text-xs text-faint">loading…</div>;
  const wf = detail.workflow;
  const options = Object.entries(detail.options ?? {});
  return (
    <div className="p-3 text-xs flex flex-col gap-4">
      <section>
        <h4 className="text-2xs font-semibold uppercase tracking-wider text-muted mb-1">Options</h4>
        {options.length === 0 ? (
          <p className="text-faint text-2xs">none</p>
        ) : (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 font-mono text-2xs">
            {options.map(([k, v]) => (
              <Field key={k} label={k}>
                {formatOption(v)}
              </Field>
            ))}
          </dl>
        )}
        <p className="text-faint text-2xs mt-1">
          Resolved from the operator config, without a repo&apos;s `.lastlight/` layer or the trigger&apos;s context. A run freezes its own at dispatch.
        </p>
      </section>
      <section>
        <h4 className="text-2xs font-semibold uppercase tracking-wider text-muted mb-1">Policy</h4>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 font-mono text-2xs">
          {Object.entries(wf.policy).map(([k, v]) => (
            <Field key={k} label={k}>
              {formatOption(v)}
            </Field>
          ))}
        </dl>
      </section>
      <section>
        <h4 className="text-2xs font-semibold uppercase tracking-wider text-muted mb-1">Park points</h4>
        {parks.length === 0 ? (
          <p className="text-faint text-2xs">none — a run of this workflow never waits, so a deploy never finds one parked</p>
        ) : (
          <ul className="font-mono text-2xs">
            {parks.map((p) => (
              <li key={p.id}>
                {p.label} <span className="text-faint">({p.kind})</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {wf.checklist && wf.checklist.length > 0 && (
        <section>
          <h4 className="text-2xs font-semibold uppercase tracking-wider text-muted mb-1">Status checklist</h4>
          <ol className="list-decimal list-inside text-2xs">
            {wf.checklist.map((s) => (
              <li key={s.key}>
                {s.label} <span className="text-faint font-mono">{s.key}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {(wf.classification || wf.chat) && (
        <section>
          <h4 className="text-2xs font-semibold uppercase tracking-wider text-muted mb-1">Routing</h4>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-2xs">
            {wf.classification && <Field label="intent">{`${wf.classification.intent} — ${wf.classification.description}`}</Field>}
            {wf.chat && <Field label="chat">{wf.chat.summary}</Field>}
          </dl>
        </section>
      )}
    </div>
  );
}

function formatOption(v: unknown): string {
  if (v === "" || v === undefined || v === null) return "—";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}
