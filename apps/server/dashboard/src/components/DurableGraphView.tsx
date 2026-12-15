import "@xyflow/react/dist/style.css";
import { useCallback, useRef, useState } from "react";
import { WorkflowGraph } from "openworkflow-graph/react";
import type { RunOverlay } from "openworkflow-graph/live";
import type {
  GraphNode,
  WorkflowGraph as WorkflowGraphDoc,
} from "openworkflow-graph/schema";

interface Props {
  /** One workflow of a committed graph document. Keep the same object between renders: a new one is laid out again. */
  graph: WorkflowGraphDoc;
  overlay?: RunOverlay;
  /** The rendered id of the selected node. */
  selectedId?: string;
  onNodeClick?: (node: GraphNode, id: string) => void;
  /** Extra controls rendered at the left of the toolbar. */
  toolbar?: React.ReactNode;
  /**
   * A plain list of what a run did. Given, the toolbar offers a third view,
   * `list`, that shows it in place of the graph.
   */
  list?: React.ReactNode;
}

type View = "summary" | "full" | "list";
const VIEW_KEY = "ll.durableGraph.view";
const VIEW_LABEL: Record<View, string> = {
  summary: "summary",
  full: "full graph",
  list: "list",
};

/** The view last picked, if this browser remembers one. */
function rememberedView(): View | null {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "summary" || v === "full" || v === "list" ? v : null;
  } catch {
    return null;
  }
}

/**
 * A durable workflow's flow graph (`openworkflow-graph/react`), with its view
 * choices: the summary (the default) or the full extracted graph, the layout
 * direction, and — for a run — a plain list of what it did. The view picked is
 * remembered in this browser; the direction is component state.
 *
 * The handler is passed through a ref so its identity never changes: the
 * component memoises its node handlers, and a fresh arrow per render would
 * re-wire them on every poll of a live run.
 */
/** A port's status messages (`phaseNote`) are bookkeeping, not flow. */
const SUMMARY = { hide: ["notify"] } as const;

export function DurableGraphView({
  graph,
  overlay,
  selectedId,
  onNodeClick,
  toolbar,
  list,
}: Props) {
  const views: View[] = list
    ? ["summary", "full", "list"]
    : ["summary", "full"];
  const [picked, setPicked] = useState<View>(
    () => rememberedView() ?? "summary",
  );
  // `list` needs a run: the definition view falls back to the summary.
  const view: View = views.includes(picked) ? picked : "summary";
  const pick = useCallback((v: View) => {
    setPicked(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
  }, []);
  const [direction, setDirection] = useState<"TD" | "LR">("TD");
  const clickRef = useRef(onNodeClick);
  clickRef.current = onNodeClick;
  const handleClick = useCallback(
    (node: GraphNode, id: string) => clickRef.current?.(node, id),
    [],
  );
  const onLayoutError = useCallback(
    (err: unknown) => console.error("[durable-graph] layout failed", err),
    [],
  );

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 flex items-center gap-3 px-2 py-1 text-2xs text-muted border-b border-hairline">
        {toolbar}
        <div
          className="ml-auto join"
          title="Summary hides status messages, folds guards and conditions into their steps, and boxes large helpers. List shows what the run did, in order."
        >
          {views.map((v) => (
            <button
              key={v}
              className={`join-item btn btn-xs ${view === v ? "btn-active" : "btn-ghost"}`}
              onClick={() => pick(v)}
            >
              {VIEW_LABEL[v]}
            </button>
          ))}
        </div>
        {view !== "list" && (
          <button
            className="btn btn-ghost btn-xs font-mono"
            onClick={() => setDirection((d) => (d === "TD" ? "LR" : "TD"))}
            title="Layout direction"
          >
            {direction === "TD" ? "↓ top-down" : "→ left-right"}
          </button>
        )}
      </div>
      {view === "list" ? (
        <div className="flex-1 min-h-0 flex flex-col">{list}</div>
      ) : (
        <div className="ll-canvas flex-1 min-h-0">
          <WorkflowGraph
            graph={graph}
            direction={direction}
            lean="end"
            minimap={false}
            summary={view === "summary" ? SUMMARY : false}
            {...(overlay ? { overlay } : {})}
            {...(selectedId ? { selectedId } : {})}
            onNodeClick={handleClick}
            onLayoutError={onLayoutError}
          />
        </div>
      )}
    </div>
  );
}
