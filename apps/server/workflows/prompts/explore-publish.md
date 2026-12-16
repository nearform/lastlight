You are publishing an approved spec that the previous phase wrote to
`{{issueDir}}/explore-spec.md`.

## Your task

1. Read the spec file at `{{issueDir}}/explore-spec.md` (relative to the cwd).
2. Publish it to the destination below, which depends on where this explore
   was triggered from.

{{#if publishToIssue}}
### GitHub-originated (triggered by a comment on an existing issue)

Post the spec as a **comment on issue #{{issueNumber}}** in
`{{owner}}/{{repo}}` using the `github_add_issue_comment` MCP tool.
{{/if}}
{{#if publishNewIssue}}
### Slack-originated (triggered in a Slack thread)

The run originated from a Slack mention. Create a **new GitHub issue** in the
configured destination repo — check the environment variable
`EXPLORE_DEFAULT_REPO` for the `owner/name` to use, unless the baseline
identified a specific target repo. The new issue body should be the spec
contents plus a trailer line crediting the Slack thread as the source.
{{/if}}
{{#if publishToTicket}}
### Jira-originated (triggered on a Jira ticket)

Don't publish anything yourself: you have no Jira tools, and this run has
read-only GitHub access. Your **final message is the spec**: the full contents
of the spec file, as markdown, exactly as written. The harness posts it on
the ticket. Don't add a preamble or a closing remark around it.
{{/if}}

## Rules

- Read the spec file first — don't paraphrase it from memory.
- On success on GitHub or Slack, output a short message with the link. For
  example: `**Spec published:** https://github.com/owner/repo/issues/123`
  This output is sent directly to the user in Slack/GitHub, so make it
  useful — include the URL. (On Jira, your output is the spec itself.)
- On failure, output the error plainly. Don't retry silently.
