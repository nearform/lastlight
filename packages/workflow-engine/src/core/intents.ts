/**
 * Intent vocabulary shared by the classifier, the chat prompt and the catalog
 * validator. Lived in the YAML schema module; it outlives it.
 */

/**
 * Intents owned by the harness itself (workflow gates / session control), not by
 * any workflow. A workflow's `classification.intent` may not claim one of these.
 * The classifier keeps their category text + examples in its base prompt template.
 */
export const RESERVED_CONTROL_INTENTS = [
  "approve",
  "reject",
  "status",
  "reset",
  "chat",
] as const;

/**
 * Uppercase prompt token for an intent — the string the classifier emits on its
 * `INTENT:` line and parses back. `qa-test` → `QATEST`, `incident` → `INCIDENT`.
 * Kept here (workflows layer) so the loader's validation and the classifier's
 * prompt/parser derive tokens the same way.
 */
export function intentToken(intent: string): string {
  return intent.toUpperCase().replace(/-/g, "");
}
