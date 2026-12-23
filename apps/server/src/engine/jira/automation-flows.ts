/**
 * The Jira Automation flows a project admin sets up when nobody can register
 * the admin webhook (#501 phase 6): what `lastlight jira automation` prints,
 * and what the e2e sends. Pure: no Jira call, no config load.
 *
 * Each flow's "Send web request" posts to `/webhooks/jira` with the webhook
 * secret in {@link AUTOMATION_SECRET_HEADER} (a flow can't sign its body) and a
 * body that mirrors the fields of the admin webhook's payload the connector
 * reads, so one parser reads both. Verified on the test board, December 2026:
 * - `{{fieldChange.toString}}` gives the labels as displayed on create
 *   (`[bug, lastlight]`) and space-separated on edit; the connector reads both;
 * - `{{comment.body}}` is wiki markup, a mention `[~accountid:<id>]`;
 * - `{{initiator}}` is whoever caused the event (empty when the editor's
 *   "validate" runs a flow without one).
 */

/** The header a flow sends the webhook secret in. */
export const AUTOMATION_SECRET_HEADER = "X-Lastlight-Secret";

export interface AutomationFlow {
  /** What to call the flow in Jira. */
  name: string;
  /** The trigger and its options, as the flow editor shows them. */
  trigger: string[];
  /** The conditions, in order, right after the trigger. */
  conditions: string[];
  /** The "Send web request" body (Custom data): JSON with smart values. */
  body: string;
}

/** The fields every body carries about the ticket. */
const ISSUE = `"issue": {
    "id": "{{issue.id}}",
    "key": "{{issue.key}}",
    "fields": { "project": { "key": "{{issue.project.key}}" }, "updated": "{{issue.updated}}" }
  }`;

/** The label flow's body: the trigger label added, on create or edit (`jira:issue_updated` with its labels change). */
export const LABEL_FLOW_BODY = `{
  "webhookEvent": "jira:issue_updated",
  "user": { "accountId": "{{initiator.accountId}}", "displayName": "{{initiator.displayName.jsonEncode}}" },
  ${ISSUE},
  "changelog": {
    "items": [
      { "field": "labels", "fromString": "{{fieldChange.fromString.jsonEncode}}", "toString": "{{fieldChange.toString.jsonEncode}}" }
    ]
  }
}`;

/** The comment flow's body (`comment_created`). */
export const COMMENT_FLOW_BODY = `{
  "webhookEvent": "comment_created",
  ${ISSUE},
  "comment": {
    "id": "{{comment.id}}",
    "body": "{{comment.body.jsonEncode}}",
    "created": "{{comment.created}}",
    "author": { "accountId": "{{comment.author.accountId}}", "displayName": "{{comment.author.displayName.jsonEncode}}" }
  }
}`;

/**
 * A regular expression (Java's, which Automation uses) matching a labels value
 * that has `label` as one whole label, in either form `{{fieldChange}}` gives:
 * space-separated (`bug lastlight`, an edit) or as displayed (`[bug, lastlight]`,
 * on create). Whole-label, not substring: "contains" would let an existing
 * `old-lastlight` stop the flow when `lastlight` is added, and the ticket would
 * be left silently unprocessed. A label may contain a comma (`foo,bar`), so the
 * separators are exactly Jira's: a space, or ", " in the displayed form. The
 * `.*` at each end makes it a full match whether the condition matches the
 * whole value or searches within it.
 */
export function labelRegex(label: string): string {
  const escaped = label.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
  return `.*(^|[\\[ ])${escaped}(, |[\\] ]|$).*`;
}

/**
 * The two flows, for a bot account and trigger label. The comment flow runs only
 * for comments that mention the bot: a comment without the mention (which Jira
 * adds to a reply to the bot) isn't for it, and every flow run uses Automation
 * steps. The label flow's last two conditions skip label edits that aren't the
 * trigger label being added, matching it as a whole label ({@link labelRegex}).
 */
export function automationFlows(o: { botAccountId: string; botName?: string; triggerLabel: string }): AutomationFlow[] {
  const bot = o.botName ? `${o.botName} (the bot account)` : "the bot account";
  const notTheBot = `User who triggered the event → is not → ${bot}`;
  return [
    {
      name: "Last Light: trigger label",
      trigger: ["Field value changed", "Fields to monitor: Labels", "Change type: Value added", "For operations: Create, Edit"],
      conditions: [
        notTheBot,
        `{{smart values}} condition: {{fieldChange.fromString}} does not match regular expression ${labelRegex(o.triggerLabel)}`,
        `{{smart values}} condition: {{fieldChange.toString}} matches regular expression ${labelRegex(o.triggerLabel)}`,
      ],
      body: LABEL_FLOW_BODY,
    },
    {
      name: "Last Light: comments",
      trigger: ["Work item commented", "Comment type: All comments"],
      conditions: [notTheBot, `{{smart values}} condition: {{comment.body}} contains [~accountid:${o.botAccountId}]`],
      body: COMMENT_FLOW_BODY,
    },
  ];
}

/** The setup, as `lastlight jira automation` prints it. */
export function renderAutomationSetup(o: {
  botAccountId: string;
  botName?: string;
  triggerLabel: string;
  projects: string[];
  url?: string | null;
}): string[] {
  const url = o.url ?? "https://<your Last Light host>/webhooks/jira";
  const lines = [
    `Jira Automation flows for Last Light (bot account ${o.botName ? `${o.botName}, ` : ""}${o.botAccountId})`,
    "",
    `In each mapped project (${o.projects.length ? o.projects.join(", ") : "none mapped yet"}): Project settings → Automation → Create flow.`,
    "Create the two flows below. Each one ends in the same action:",
    "",
    "  Send web request",
    `    URL:     ${url}`,
    "    Method:  POST",
    "    Headers: Content-Type: application/json",
    `             ${AUTOMATION_SECRET_HEADER}: <the value of JIRA_WEBHOOK_SECRET>   (tick Hidden)`,
    "    Body:    Custom data, the flow's JSON below",
    "",
    "A hidden header value is lost when a flow is duplicated or exported: re-enter it.",
    "Turn off the admin webhook if this deployment has one, or each event arrives twice.",
  ];
  for (const [i, f] of automationFlows(o).entries()) {
    lines.push("", `── Flow ${i + 1}: ${f.name} ──`, "", "  Trigger:");
    for (const t of f.trigger) lines.push(`    ${t}`);
    lines.push("  Conditions:");
    for (const c of f.conditions) lines.push(`    ${c}`);
    lines.push("  Body:", ...f.body.split("\n").map((l) => `    ${l}`));
  }
  lines.push(
    "",
    "If a flow doesn't seem to work: add a Log action with the same body before the web request",
    "(its audit log shows what the flow sends), and look for \"Dropped Jira event\" in Last Light's log.",
  );
  return lines;
}
