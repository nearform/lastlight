import { getCrons } from "./loader.js";
import { listWorkflows, workflowByIntent } from "./catalog.js";
import { getBotName } from "../config/config.js";
import {
  isCommandMatcher,
  isEventMatcher,
  isIntentMatcher,
  matcherEvents,
  matcherIntents,
  type IntentMatcher,
  type RequestSurface,
  type TriggerEventType,
  type WorkflowDefinition,
} from "lastlight-workflow-engine/durable";
import { candidates, DEFAULT_COMMAND_SURFACES, DEFAULT_INTENT_SURFACES, namesIntent } from "./triggers/match.js";

/**
 * The in-process handlers the router dispatches a reserved control intent to
 * (`src/engine/router.ts`). They are not workflows, so nothing declares them.
 */
export const CONTROL_INTENT_HANDLERS: Readonly<Record<string, string>> = {
  reset: "chat-reset",
  status: "status-report",
  approve: "approval-response",
  reject: "approval-response",
  chat: "chat",
};

/**
 * The handler a classified intent reaches from Slack: the first workflow whose
 * `on:` names the intent there, else the workflow that claims it, else the
 * control handler, else the intent itself (#435 Phase 6: from `on:`, no longer
 * from a `routes.slack` map).
 */
export function resolveIntentHandler(intent: string): string {
  const defs = listWorkflows();
  const named = candidates(defs, { kind: "intent", intent, surface: "slack" }).find(
    (c) => isIntentMatcher(c.matcher) && namesIntent(c.matcher, intent),
  );
  return named?.workflow.name ?? workflowByIntent(intent)?.name ?? CONTROL_INTENT_HANDLERS[intent] ?? intent;
}

/**
 * The workflows an issue trigger reaches: an `issue.opened` or `issue.labeled`
 * event matcher, or the `build` request on an issue. The board may dispatch
 * only these (or a configured stage's own workflow) — see `admin/routes.ts`.
 */
export function issueTriggerWorkflows(defs: readonly WorkflowDefinition[] = listWorkflows()): Set<string> {
  const names = new Set<string>();
  for (const type of ["issue.opened", "issue.labeled"] as const) {
    for (const c of candidates(defs, { kind: "event", type })) names.add(c.workflow.name);
    // A label-specific matcher reacts to its own label only.
    for (const d of defs) {
      for (const m of d.on ?? []) {
        if (isEventMatcher(m) && m.label !== undefined && matcherEvents(m).includes(type)) names.add(d.name);
      }
    }
  }
  for (const c of candidates(defs, { kind: "intent", intent: "build", surface: "issue" })) {
    if (isIntentMatcher(c.matcher) && namesIntent(c.matcher, "build")) names.add(c.workflow.name);
  }
  return names;
}

/**
 * The workflow a PR's `build` request reaches (`@bot build` on a PR, today
 * `pr-fix`): what "fix this PR" means when nothing has fixed it yet. Read off
 * `on:`, as the router reads it; `pr-fix` when nothing declares it.
 */
export function prBuildWorkflow(defs: readonly WorkflowDefinition[] = listWorkflows()): string {
  const named = candidates(defs, { kind: "intent", intent: "build", surface: "pr" }).find(
    (c) => isIntentMatcher(c.matcher) && namesIntent(c.matcher, "build"),
  );
  return named?.workflow.name ?? "pr-fix";
}

export type TriggerInfo =
  | { kind: "cron"; name: string; schedule: string }
  | { kind: "github"; event: string; description: string }
  | { kind: "slack"; command: string; description: string }
  | { kind: "mention"; description: string }
  | { kind: "internal"; description: string };

const EVENT_DESCRIPTIONS: Record<TriggerEventType, string> = {
  "issue.opened": "An issue is opened",
  "issue.reopened": "An issue is reopened",
  "issue.labeled": "An issue is labeled",
  "pr.opened": "A PR is opened",
  "pr.synchronize": "A PR is updated",
  "pr.reopened": "A PR is reopened",
  "pr.labeled": "A PR is labeled",
  "pr.review_requested": "A review is requested from the bot",
  "pr.checks_failed": "A PR's checks failed",
  "pr.checks_passed": "A PR's checks passed",
  "pr.checks_settled": "A PR's checks settled",
  "comment.created": "A comment is posted",
  "ticket.labeled": "A Jira ticket is labeled",
};

/** What follows a command verb, for the trigger table. */
const COMMAND_ARGS: Readonly<Record<string, string>> = {
  verify: " <claim>",
  "qa-test": " <target>",
  demo: " <notes>",
  retry: " [reason]",
};

function surfaceText(surfaces: readonly RequestSurface[]): string {
  const gh = surfaces.filter((s) => s === "issue" || s === "pr").map((s) => (s === "pr" ? "PR" : "issue"));
  if (!gh.length) return "";
  return `${gh[0] === "issue" ? "an" : "a"} ${gh.join(" / ")} comment`;
}

/** `, if <guard>` when the matcher is guarded: the row does not always run. */
function guardText(m: { guard?: { guardName: string } }): string {
  return m.guard ? ` (if ${m.guard.guardName})` : "";
}

/**
 * One Slack row of an intent matcher. The workflow's `chat:` phrase (or its
 * summary) describes ITS intent only: the workflow's own
 * `classification.intent`, or the matcher's one intent when the workflow
 * classifies none. Any other intent the matcher names gets a neutral label
 * naming that intent, and `"*"` is labelled by its tier.
 */
function slackRow(def: WorkflowDefinition, m: IntentMatcher, intent: string): TriggerInfo {
  const row = slackRowUnguarded(def, m, intent);
  // A guarded matcher says so, like every other row: it does not always run.
  return { ...row, description: `${row.description}${guardText(m)}` };
}

function slackRowUnguarded(
  def: WorkflowDefinition,
  m: IntentMatcher,
  intent: string,
): { kind: "slack"; command: string; description: string } {
  if (intent === "*") {
    const what =
      m.tier === "claim"
        ? "any request, before every other workflow"
        : m.tier === "fallback"
          ? "any request no other workflow takes"
          : "any request";
    return { kind: "slack", command: "*", description: `Slack: ${what}` };
  }
  const own = def.classification ? def.classification.intent === intent : matcherIntents(m).length === 1;
  if (!own) return { kind: "slack", command: intent, description: `Slack: a "${intent}" request` };
  // The workflow's own `chat:` block, the same source the chat agent
  // advertises from (`engine/chat/chat-prompt.ts`), falling back to its
  // summary when it has no phrase to type.
  const trigger = def.chat?.trigger;
  const summary = def.chat?.summary ?? def.classification?.description ?? intent;
  return { kind: "slack", command: intent, description: trigger ? `Slack: \`${trigger}\`` : `Slack: ${summary}` };
}

/** One workflow's rows, read off its `on:` (and its `chat:` block for Slack). */
function onTriggers(def: WorkflowDefinition, bot: string): TriggerInfo[] {
  const out: TriggerInfo[] = [];
  for (const m of def.on ?? []) {
    if (isEventMatcher(m)) {
      for (const event of matcherEvents(m)) {
        const base = EVENT_DESCRIPTIONS[event];
        out.push({ kind: "github", event, description: `${m.label ? `${base} \`${m.label}\`` : base}${guardText(m)}` });
      }
    } else if (isCommandMatcher(m)) {
      const where = surfaceText(m.in ?? DEFAULT_COMMAND_SURFACES);
      out.push({
        kind: "mention",
        description: `\`${bot} ${m.command}${COMMAND_ARGS[m.command] ?? ""}\` on ${where} (maintainers only)${guardText(m)}`,
      });
    } else if (isIntentMatcher(m)) {
      const surfaces = m.in ?? DEFAULT_INTENT_SURFACES;
      const where = surfaceText(surfaces);
      for (const intent of matcherIntents(m)) {
        if (where) {
          const ask = intent === "*" ? "<message>" : `${intent} …`;
          out.push({ kind: "mention", description: `\`${bot} ${ask}\` on ${where}${guardText(m)}` });
        }
        if (surfaces.includes("jira")) {
          out.push({ kind: "mention", description: `A Jira mention (${intent === "*" ? "any request" : intent})${guardText(m)}` });
        }
        if (surfaces.includes("slack")) out.push(slackRow(def, m, intent));
      }
    }
  }
  // One row per distinct line (a workflow may name an event in two matchers).
  const seen = new Set<string>();
  return out.filter((t) => {
    const key = JSON.stringify(t);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function getWorkflowTriggers(workflowName: string): TriggerInfo[] {
  const cronTriggers: TriggerInfo[] = getCrons()
    .filter((c) => c.workflow === workflowName)
    .map((c) => ({ kind: "cron" as const, name: c.name, schedule: c.schedule }));
  const def = listWorkflows().find((d) => d.name === workflowName);
  return [...cronTriggers, ...(def ? onTriggers(def, `@${getBotName()}`) : [])];
}

export function getWorkflowTriggerKinds(workflowName: string): TriggerInfo["kind"][] {
  const triggers = getWorkflowTriggers(workflowName);
  const seen = new Set<TriggerInfo["kind"]>();
  for (const t of triggers) seen.add(t.kind);
  const order: TriggerInfo["kind"][] = ["cron", "github", "mention", "slack", "internal"];
  return order.filter((k) => seen.has(k));
}
