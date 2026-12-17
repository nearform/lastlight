import { useCallback, useEffect, useState } from "react";
import { AtSign, Clock, Code2, MessagesSquare, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { api, type WorkflowSummary, type TriggerInfo, type TriggerKind } from "../api";
import {
  useUrlState,
  nullableStringParser,
  nullableStringSerializer,
  enumParser,
  enumSerializer,
} from "../hooks/useUrlState";
import { Split, SplitPane, SplitHandle } from "./Split";
import { Tabs, TabButton } from "./Tabs";
import { useIsNarrow } from "../hooks/useIsNarrow";
import { DurableWorkflowDefinition } from "./DurableWorkflowDefinition";

/**
 * The panes of this page when narrow, as tabs in one strip: the workflow list
 * and the selected workflow. `wfview` once also carried `phase | content |
 * yaml` (the YAML-era browser); those values now fall back to the workflow.
 */
const DEF_PANES = ["workflows", "diagram"] as const;
type DefPane = (typeof DEF_PANES)[number];

/**
 * Workflow Definitions browser. Lists the server's registered durable
 * workflows and draws the selected one's extracted graph
 * (`DurableWorkflowDefinition`: graph, step / prompt / settings panels).
 */
export function WorkflowDefinitions() {
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedName, setSelectedName] = useUrlState<string | null>(
    "wf",
    null,
    nullableStringParser,
    nullableStringSerializer,
  );
  const narrow = useIsNarrow();
  const [pane, setPane] = useUrlState<DefPane>(
    "wfview",
    "diagram",
    enumParser(DEF_PANES, "diagram"),
    enumSerializer<DefPane>("diagram"),
  );

  const selectedSummary = workflows.find((w) => w.name === selectedName);
  const onToggled = useCallback((name: string, on: boolean) => {
    setWorkflows((prev) => prev.map((wf) => (wf.name === name ? { ...wf, enabled: on } : wf)));
  }, []);

  // Load the workflow list.
  useEffect(() => {
    let cancelled = false;
    api
      .workflows()
      .then((res) => {
        if (cancelled) return;
        setWorkflows(res.workflows);
        setListError(null);
        if (!selectedName && res.workflows.length > 0) {
          setSelectedName(res.workflows[0]!.name);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setListError(err instanceof Error ? err.message : "Failed to load workflows");
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const listPane = (
    <div className="h-full bg-base-200/40 overflow-y-auto flex flex-col">
      {listError && (
        <div className="px-3 py-2 text-2xs text-error border-b border-hairline">{listError}</div>
      )}
      <ul className="flex-1">
        {workflows.map((wf) => {
          const active = wf.name === selectedName;
          return (
            <li key={wf.name} className="border-b border-hairline">
              <button
                onClick={() => setSelectedName(wf.name)}
                className={clsx(
                  "w-full flex flex-col items-start gap-0.5 py-2 px-3 text-left transition-colors",
                  active
                    ? "bg-primary/15 border-l-2 border-l-primary -ml-px pl-[10px]"
                    : "hover:bg-base-300/40 border-l-2 border-l-transparent -ml-px pl-[10px]",
                )}
              >
                <div className="flex items-center gap-2 w-full">
                  <span
                    className={clsx(
                      "text-sm font-mono truncate",
                      wf.enabled === false ? "text-faint line-through" : "text-strong",
                    )}
                  >
                    {wf.name}
                  </span>
                  {wf.enabled === false && (
                    <span className="ll-status badge text-error badge-xs font-mono">disabled</span>
                  )}
                  <span className="ml-auto badge badge-ghost badge-xs font-mono">{wf.kind}</span>
                </div>
                {wf.description && (
                  <span className="text-2xs text-muted line-clamp-2">{wf.description}</span>
                )}
                <div className="flex gap-2 items-center text-2xs text-faint font-mono">
                  {wf.version && <span>v{wf.version}</span>}
                  {wf.steps !== undefined && <span>{wf.steps} steps</span>}
                  {wf.parks && wf.parks.length > 0 && (
                    <span className="text-info" title={wf.parks.map((p) => p.label).join(", ")}>
                      parks
                    </span>
                  )}
                  {wf.hasGraph === false && <span className="text-warning">no graph</span>}
                  {wf.triggerKinds.length > 0 && (
                    <span className="ml-auto flex items-center gap-1">
                      {wf.triggerKinds.map((k) => (
                        <TriggerKindIcon key={k} kind={k} />
                      ))}
                    </span>
                  )}
                </div>
              </button>
            </li>
          );
        })}
        {workflows.length === 0 && !listError && (
          <li className="p-6 text-center text-faint text-xs">no workflows</li>
        )}
      </ul>
    </div>
  );


  const detail = selectedSummary ? (
    <DurableWorkflowDefinition
      key={selectedSummary.name}
      summary={selectedSummary}
      narrow={narrow}
      onToggled={onToggled}
      renderTriggers={(t) => <TriggerList triggers={t} />}
    />
  ) : (
    <div className="h-full flex-1 flex items-center justify-center text-faint text-sm">
      {selectedName ? `no workflow named ${selectedName}` : "select a workflow"}
    </div>
  );

  if (narrow) {
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <Tabs className="px-2 bg-base-200/40">
          <TabButton active={pane === "workflows"} onClick={() => setPane("workflows")}>
            Workflows
          </TabButton>
          <TabButton active={pane !== "workflows"} onClick={() => setPane("diagram")}>
            Workflow
          </TabButton>
        </Tabs>
        {pane === "workflows" ? <div className="flex-1 min-h-0">{listPane}</div> : detail}
      </div>
    );
  }

  return (
    // The wrapper, not the Split, is what `flex-1` sizes: the group sets its
    // own `height: 100%`, which only means anything against a parent whose
    // height is already resolved.
    <div className="flex-1 min-h-0">
    <Split id="ll-wf-defs" panelIds={["workflows", "detail"]}>
      <SplitPane
        id="workflows"
        defaultSize="18%"
        minSize="10%"
        className="border-r border-hairline"
      >
        {listPane}
      </SplitPane>
      <SplitHandle />
      <SplitPane id="detail" minSize="40%">
        {detail}
      </SplitPane>
    </Split>
    </div>
  );
}

// ── Trigger surfaces ───────────────────────────────────────────────────

const TRIGGER_KIND_META: Record<
  TriggerKind,
  { label: string; Icon: typeof Clock; tone: string; sigil: string }
> = {
  cron: { label: "cron", Icon: Clock, tone: "text-info", sigil: "⏰" },
  github: { label: "GitHub event", Icon: Code2, tone: "text-success", sigil: "🪝" },
  mention: { label: "@mention", Icon: AtSign, tone: "text-warning", sigil: "@" },
  slack: {
    label: "Slack command",
    Icon: MessagesSquare,
    tone: "text-secondary",
    sigil: "/",
  },
  internal: { label: "internal chain", Icon: RefreshCw, tone: "text-muted", sigil: "↻" },
};

/** Tiny icon used in the workflow list to summarise trigger types at a glance. */
function TriggerKindIcon({ kind }: { kind: TriggerKind }) {
  const meta = TRIGGER_KIND_META[kind];
  return (
    <span title={meta.label} className={clsx("inline-flex items-center", meta.tone)}>
      <meta.Icon className="w-3 h-3" />
    </span>
  );
}

/**
 * Full trigger list shown under the workflow header. Cron rows include the
 * schedule; GitHub/Slack rows include the event/command identifier.
 */
function TriggerList({ triggers }: { triggers: TriggerInfo[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-2xs font-semibold uppercase tracking-wider text-muted">
        Triggered by
      </span>
      <ul className="flex flex-col gap-0.5 text-2xs">
        {triggers.map((t, i) => (
          <li key={i} className="flex items-start gap-1.5">
            <span className="mt-0.5">
              <TriggerKindIcon kind={t.kind} />
            </span>
            <TriggerLine trigger={t} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function TriggerLine({ trigger }: { trigger: TriggerInfo }) {
  switch (trigger.kind) {
    case "cron":
      return (
        <span>
          <span className="font-mono text-info">{trigger.schedule}</span>{" "}
          <span className="text-muted">— cron `{trigger.name}`</span>
        </span>
      );
    case "github":
      return (
        <span>
          <span className="font-mono text-success">{trigger.event}</span>{" "}
          <span className="text-muted">— {trigger.description}</span>
        </span>
      );
    case "slack":
      return (
        <span>
          {/* A wildcard intent matcher (`"*"`) is any request, not a typed command. */}
          <span className="font-mono text-secondary">{trigger.command === "*" ? "*" : `/${trigger.command}`}</span>{" "}
          <span className="text-muted">— {trigger.description}</span>
        </span>
      );
    case "mention":
    case "internal":
      return <span className="text-strong">{trigger.description}</span>;
  }
}
