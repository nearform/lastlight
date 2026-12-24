/**
 * A Jira Automation flow body as Jira renders it (#501 phase 6): each
 * `{{smart.value}}` replaced from `values`, `.jsonEncode` escaped for a JSON
 * string as Automation does. A smart value with no entry renders empty, as an
 * unset one does in Jira.
 */
export function fillSmartValues(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{\s*([\w.]+?)(\.jsonEncode)?\s*\}\}/g, (_all, name: string, encode?: string) => {
    const v = values[name] ?? "";
    return encode ? JSON.stringify(v).slice(1, -1) : v;
  });
}

/** What KAN's flows rendered on the test board (December 2026), for a ticket and a comment on it. */
export const KAN_SMART_VALUES = {
  "issue.id": "10088",
  "issue.key": "KAN-14",
  "issue.project.key": "KAN",
  "issue.updated": "2026-12-22T17:16:11.6+0000",
  "initiator.accountId": "712020:92d34d37-cf7f-48d4-8ebf-a6b13b5599d9",
  "initiator.displayName": "Lily Kazinka",
  "comment.id": "10160",
  "comment.created": "2026-12-22T17:41:33.5+0000",
  "comment.author.accountId": "712020:92d34d37-cf7f-48d4-8ebf-a6b13b5599d9",
  "comment.author.displayName": "Lily Kazinka",
} as const;
