/** The Jira Automation flows `lastlight jira automation` prints (#501 phase 6). */
import { describe, expect, it } from "vitest";
import { automationFlows, AUTOMATION_SECRET_HEADER, COMMENT_FLOW_BODY, LABEL_FLOW_BODY, renderAutomationSetup } from "#src/engine/jira/automation-flows.js";
import { screenJiraDelivery } from "#src/connectors/jira/normalize.js";
import { fillSmartValues, KAN_SMART_VALUES } from "../../helpers/automation.js";

const BOT = "712020:1f253923-4165-454d-afa8-dbb51ba51b02";
const LILY = KAN_SMART_VALUES["initiator.accountId"];
const ctx = {
  botAccountId: BOT,
  botName: "last-light",
  allowedAccountIds: [LILY],
  projects: { KAN: { repo: "acme/app" } },
  triggerLabel: "lastlight",
};

describe("the flows' bodies, as Jira renders them", () => {
  it("a ticket created with the trigger label (labels as displayed: [lastlight]) is a label event", () => {
    const body = fillSmartValues(LABEL_FLOW_BODY, { ...KAN_SMART_VALUES, "fieldChange.fromString": "", "fieldChange.toString": "[lastlight]" });
    const r = screenJiraDelivery(JSON.parse(body), ctx);
    expect(r.ok && r.candidate).toMatchObject({ type: "ticket.labeled", key: "KAN-14", accountId: LILY, displayName: "Lily Kazinka" });
  });

  it("the label added on an edit (labels space-separated) is one too", () => {
    const body = fillSmartValues(LABEL_FLOW_BODY, { ...KAN_SMART_VALUES, "fieldChange.fromString": "bug", "fieldChange.toString": "bug lastlight" });
    expect(screenJiraDelivery(JSON.parse(body), ctx).ok).toBe(true);
  });

  it("a comment mentioning the bot is a comment event, its mention read as one, multi-line text and quotes intact", () => {
    const text = `[~accountid:${BOT}] explore "dark mode"\nfor the settings page`;
    const body = fillSmartValues(COMMENT_FLOW_BODY, { ...KAN_SMART_VALUES, "comment.body": text });
    const r = screenJiraDelivery(JSON.parse(body), ctx);
    expect(r.ok && r.candidate).toMatchObject({ type: "ticket.comment", key: "KAN-14", commentId: "10160", mentioned: true });
    expect(JSON.parse(body).comment.body).toBe(text);
  });
});

describe("automationFlows / renderAutomationSetup", () => {
  const setup = renderAutomationSetup({ botAccountId: BOT, botName: "LastLight Test", triggerLabel: "lastlight", projects: ["KAN"], url: "https://ll.example/webhooks/jira" });
  const text = setup.join("\n");

  it("fills in the bot's account id in the comment flow's mention condition, and the label in the label flow's", () => {
    // A deployment's own trigger label, not the default: it comes from config, never hard-coded.
    const [label, comments] = automationFlows({ botAccountId: BOT, triggerLabel: "ai-please" });
    expect(comments!.conditions).toContain(`{{smart values}} condition: {{comment.body}} contains [~accountid:${BOT}]`);
    expect(label!.conditions.join("\n")).toMatch(/fromString}} does not contain ai-please[\s\S]*toString}} contains ai-please/);
    expect(label!.conditions.join("\n")).not.toMatch(/lastlight/);
    expect(label!.trigger).toEqual(["Field value changed", "Fields to monitor: Labels", "Change type: Value added", "For operations: Create, Edit"]);
  });

  it("prints the url, the header (never the secret), both flows and both bodies", () => {
    expect(text).toContain("URL:     https://ll.example/webhooks/jira");
    expect(text).toContain(`${AUTOMATION_SECRET_HEADER}: <the value of JIRA_WEBHOOK_SECRET>`);
    expect(text).toContain("Flow 1: Last Light: trigger label");
    expect(text).toContain("Flow 2: Last Light: comments");
    expect(text).toContain("User who triggered the event → is not → LastLight Test (the bot account)");
    expect(text).toContain('"webhookEvent": "comment_created"');
    expect(text).toContain('"webhookEvent": "jira:issue_updated"');
    expect(text).toContain("In each mapped project (KAN)");
  });

  it("says where the url goes when none is configured", () => {
    expect(renderAutomationSetup({ botAccountId: BOT, triggerLabel: "lastlight", projects: [] }).join("\n")).toContain(
      "URL:     https://<your Last Light host>/webhooks/jira",
    );
  });
});
