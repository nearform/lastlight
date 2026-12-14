/**
 * The committed flow graphs of the durable ports (#435, decisions 10 and 21):
 * `workflow-graphs/<name>@<version>.json`, extracted by `openworkflow-graph`.
 *
 * - every built-in port extracts with zero opaque nodes and zero opaque names;
 * - every port has its graph committed, and the committed file matches its
 *   source (drift): regenerate with `pnpm --filter lastlight-core graphs`.
 *
 * The compatibility diff against the base branch is `graphs:check`, a CI step.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { GraphDocument } from "openworkflow-graph";
import { builtInDurableWorkflows } from "#src/workflows/durable/workflows/index.js";
import {
  extractPorts,
  graphDocumentFor,
  graphFileName,
  GRAPHS_DIR,
  problems,
  serialise,
} from "../../../scripts/workflow-graphs.js";

const REGENERATE = "out of date: run `pnpm --filter lastlight-core graphs` and commit workflow-graphs/";

let doc: GraphDocument;
beforeAll(() => {
  doc = extractPorts();
}, 120_000);

describe("durable port graphs", () => {
  it("extract with no errors, no opaque nodes and no opaque names", () => {
    expect(problems(doc)).toEqual([]);
  });

  it("cover exactly the registered ports, at their versions", () => {
    const extracted = doc.workflows.map((w) => `${w.name}@${w.version}`).sort();
    const registered = builtInDurableWorkflows.map((d) => `${d.name}@${d.version}`).sort();
    expect(extracted).toEqual(registered);
  });

  it("are committed, and match their source", () => {
    for (const wf of doc.workflows) {
      const file = join(GRAPHS_DIR, graphFileName(wf));
      expect(existsSync(file), `${graphFileName(wf)} is missing: ${REGENERATE}`).toBe(true);
      expect(readFileSync(file, "utf8"), `${graphFileName(wf)} is ${REGENERATE}`).toBe(serialise(graphDocumentFor(doc, wf)));
    }
  });
});
