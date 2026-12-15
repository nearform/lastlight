import "@xyflow/react/dist/style.css";
import { useCallback, useRef, useState } from "react";
import { WorkflowGraph } from "openworkflow-graph/react";
import type { RunOverlay } from "openworkflow-graph/live";
import type { GraphNode, WorkflowGraph as WorkflowGraphDoc } from "openworkflow-graph/schema";

interface Props {
  /** One workflow of a committed graph document. Keep the same object between renders: a new one is laid out again. */
  graph: WorkflowGraphDoc;
  overlay?: RunOverlay;
  /** The rendered id of the selected node. */
  selectedId?: string;
  onNodeClick?: (node: GraphNode, id: string) => void;
  /** Extra controls rendered at the left of the toolbar. */
  toolbar?: React.ReactNode;
}

/**
 * A durable workflow's flow graph (`openworkflow-graph/react`), with the two
 * view choices the demo site offers: collapse helper subgraphs (a port's
 * `phaseNote` / `guardedPhase` calls fold into one node each) and the layout
 * direction. Both are viewing choices, kept in component state.
 *
 * The handler is passed through a ref so its identity never changes: the
 * component memoises its node handlers, and a fresh arrow per render would
 * re-wire them on every poll of a live run.
 */
export function DurableGraphView({ graph, overlay, selectedId, onNodeClick, toolbar }: Props) {
  const [collapse, setCollapse] = useState(false);
  const [direction, setDirection] = useState<"TD" | "LR">("TD");
  const clickRef = useRef(onNodeClick);
  clickRef.current = onNodeClick;
  const handleClick = useCallback((node: GraphNode, id: string) => clickRef.current?.(node, id), []);
  const onLayoutError = useCallback((err: unknown) => console.error("[durable-graph] layout failed", err), []);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 flex items-center gap-3 px-2 py-1 text-2xs text-muted border-b border-hairline">
        {toolbar}
        <label className="ml-auto flex items-center gap-1 cursor-pointer" title="Fold helper calls (phase notes, guarded phases) into one node each">
          <input type="checkbox" className="checkbox checkbox-xs" checked={collapse} onChange={(e) => setCollapse(e.target.checked)} />
          collapse helpers
        </label>
        <button
          className="btn btn-ghost btn-xs font-mono"
          onClick={() => setDirection((d) => (d === "TD" ? "LR" : "TD"))}
          title="Layout direction"
        >
          {direction === "TD" ? "↓ top-down" : "→ left-right"}
        </button>
      </div>
      <div className="ll-canvas flex-1 min-h-0">
        <WorkflowGraph
          graph={graph}
          direction={direction}
          collapse={collapse}
          {...(overlay ? { overlay } : {})}
          {...(selectedId ? { selectedId } : {})}
          onNodeClick={handleClick}
          onLayoutError={onLayoutError}
        />
      </div>
    </div>
  );
}
