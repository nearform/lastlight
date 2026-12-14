/**
 * A YAML scenario and its durable twin (#435 Phase 2): the same webhook, the
 * same scripts, once on each engine. The YAML run writes
 * `histories/<scenario>.json`, the durable one `histories/<scenario>-durable.json`,
 * and {@link expectTwinHistories} asserts the two record the same behaviour.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { HISTORIES_DIR, type History, type HarnessOptions } from "./harness.js";

export type Engine = "yaml" | "durable";

export interface Twin {
  engine: Engine;
  scenario: string;
  /** Harness options that put the workflow on this engine. */
  options: Pick<HarnessOptions, "scenario" | "config" | "durableWorkflows">;
}

/** Both engines for `scenario`, the durable one with `definition` registered. */
export function twins(scenario: string, definition: WorkflowDefinition): Twin[] {
  return [
    { engine: "yaml", scenario, options: { scenario } },
    {
      engine: "durable",
      scenario: `${scenario}-durable`,
      options: { scenario: `${scenario}-durable`, config: { durable: { enabled: true } }, durableWorkflows: [definition] },
    },
  ];
}

const read = (scenario: string): History => JSON.parse(readFileSync(join(HISTORIES_DIR, `${scenario}.json`), "utf8")) as History;

/**
 * The two recorded histories match, bar the scenario name. `yamlOnlyPhases`
 * names phase-ledger rows only the YAML engine writes (a `type: context`
 * marker has no durable step), dropped from the YAML side before comparing.
 *
 * `foldRepeatedPhases`: drop a ledger row that repeats an earlier one (same
 * phase, same outcome) on both sides first. A YAML run re-walks its phases
 * from the top on every resume, re-appending the ones already done, and a
 * generic-loop round that meets its condition appends its label twice ("work
 * complete", then "condition met"); every reader folds the ledger last-wins,
 * so neither repeat is behaviour. A durable step appends once.
 */
export function expectTwinHistories(
  scenario: string,
  yamlOnlyPhases: readonly string[] = [],
  opts: {
    foldRepeatedPhases?: boolean;
    foldRepeatedLabelMoves?: boolean;
    /**
     * Applied to every Slack message text (both sides) before comparing: how a
     * scenario names an ACCEPTED difference inside a message (say, a checklist
     * line a YAML resume rewrites), so the rest of the transcript still has to match.
     */
    slackText?: (text: string) => string;
    /**
     * Executions rows that run CONCURRENTLY (a fan-out's lanes): each
     * consecutive run of rows whose skill matches is compared as a set, in
     * skill order, on both sides. Lanes start together, and which one's row
     * lands first is scheduling, not behaviour.
     */
    concurrentRows?: RegExp;
    /** Applied to every Slack thread (both sides, after `slackText`): narrows what is compared. */
    slackThread?: (thread: NonNullable<History["slack"]>[number]) => NonNullable<History["slack"]>[number];
  } = {},
): void {
  const yaml = read(scenario);
  const durable = read(`${scenario}-durable`);
  const fold = (phases: History["runs"][number]["phases"]) =>
    opts.foldRepeatedPhases
      ? phases.filter((p, i) => !phases.slice(0, i).some((q) => q.phase === p.phase && q.success === p.success))
      : phases;
  // `foldRepeatedLabelMoves`: drop a label call that repeats one already made
  // since the last non-label call. The YAML run finishes its row more than
  // once (a BLOCKED rule's `failWorkflow`, then the scheduler's own), and the
  // stage observer re-asserts the same label move each time: idempotent
  // (`stage-observer.ts`), so not behaviour. A durable row finishes once.
  const isLabelCall = (c: string) => / \/repos\/[^ ]+\/issues\/\d+\/labels(\/[^/]+)?$/.test(c);
  const foldLabels = (calls: string[]) => {
    if (!opts.foldRepeatedLabelMoves) return calls;
    const out: string[] = [];
    let seen = new Set<string>();
    for (const c of calls) {
      if (!isLabelCall(c)) {
        seen = new Set();
        out.push(c);
      } else if (!seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    return out;
  };
  const unorder = (execs: History["runs"][number]["executions"]) => {
    const re = opts.concurrentRows;
    if (!re) return execs;
    const out: typeof execs = [];
    for (let i = 0; i < execs.length; ) {
      if (!re.test(execs[i]!.skill)) {
        out.push(execs[i++]!);
        continue;
      }
      let j = i;
      while (j < execs.length && re.test(execs[j]!.skill)) j++;
      out.push(...execs.slice(i, j).sort((a, b) => a.skill.localeCompare(b.skill)));
      i = j;
    }
    return out;
  };
  const slackText = opts.slackText ?? ((t: string) => t);
  const slackThread = opts.slackThread ?? ((t: NonNullable<History["slack"]>[number]) => t);
  const strip = (h: History): History => ({
    ...h,
    github: foldLabels(h.github),
    ...(h.slack
      ? {
          slack: h.slack.map((t) =>
            slackThread({
              ...t,
              messages: t.messages.map((m) => ({ ...m, text: slackText(m.text) })),
              ...(t.conversation ? { conversation: t.conversation.map(slackText) } : {}),
            }),
          ),
        }
      : {}),
    scenario: "",
    runs: h.runs.map((r) => ({
      ...r,
      executions: unorder(r.executions),
      phases: fold(r.phases.filter((p) => !yamlOnlyPhases.includes(p.phase))),
    })),
  });
  expect(strip(durable)).toEqual(strip(yaml));
}
