/**
 * The labels the harness reads, from the operator's config, for
 * {@link agentLabelPolicy}: every autonomy stage's `enter` and `running`
 * label, the hold label and `review.requestLabel`.
 */
import { getAutonomyConfig, getHoldLabel, getReviewConfig } from "../../../config/config.js";
import type { ControlLabels } from "./issue-actions.js";

export function harnessControlLabels(): ControlLabels {
  const stages = Object.values(getAutonomyConfig().stages ?? {});
  const stageEnter = stages.map((s) => s.enter).filter((l): l is string => typeof l === "string" && l.length > 0);
  const other = [
    ...stages.map((s) => s.running),
    getHoldLabel(),
    getReviewConfig().requestLabel,
  ].filter((l): l is string => typeof l === "string" && l.length > 0);
  return { stageEnter, other };
}
