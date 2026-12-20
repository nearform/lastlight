/**
 * The labels the harness reads, from the operator's config, for
 * {@link agentLabelPolicy}: every autonomy stage's `enter`, `running`,
 * `on_success` and `on_failure` label, the hold label, `review.requestLabel`
 * and the security-scan markers.
 */
import { getAutonomyConfig, getHoldLabel, getReviewConfig } from "../../../config/config.js";
import type { ControlLabels } from "./issue-actions.js";

/**
 * The labels that mark a security-scan summary issue (`security-scan`: the
 * next scan's anchor, and comments there route to `security-feedback`) and a
 * finding broken out of one (`security`).
 */
export const SECURITY_SCAN_LABELS: readonly string[] = ["security-scan", "security"];

const present = (l: unknown): l is string => typeof l === "string" && l.length > 0;

export function harnessControlLabels(): ControlLabels {
  const stages = Object.values(getAutonomyConfig().stages ?? {});
  const stageEnter = stages.map((s) => s.enter).filter(present);
  const stageExit = stages.flatMap((s) => [s.on_success, s.on_failure]).filter(present);
  const other = [
    ...stages.map((s) => s.running),
    getHoldLabel(),
    getReviewConfig().requestLabel,
    ...SECURITY_SCAN_LABELS,
  ].filter(present);
  return { stageEnter, stageExit, other };
}
