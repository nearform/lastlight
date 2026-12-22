---
name: issue-comment
description: Handle a non-build maintainer comment on an issue, PR or Jira ticket — close, reopen, label, dedupe, answer a brief question, or triage (GitHub actions on GitHub only). Action-only; redirect anything that needs code changes to /build. Your final message is the reply — the harness posts it; never post it yourself.
version: 3.0.0
tags: [github, issues, comments]
---

# Issue Comment

`botMention` in the Context block is this deployment's handle; use it in every command you suggest (written `<botMention>` below), never a hardcoded name.

A maintainer @mentioned the bot on an issue or PR with a request that is **not**
asking for code changes. Do the one bounded thing they asked, reply in one short
message, and stop.

## How your reply is delivered

Your **final message is the reply** — the harness posts it for you as one comment.
So:

- Always end with a reply, even to a "thanks". Your final message must be only
  the reply, in clean markdown — no narration of what you did on the way.
- **Do NOT post it yourself** with `github_add_issue_comment` — the harness
  delivers it, and posting it too would double-post.

## When the subject is a Jira ticket

If the context has a `jira` value (`key`, `url`), the mention came from Jira
ticket `jira.key`, not from a GitHub issue:

- **The ticket is in your context, and that's all of it you can see.**
  In `contextSnapshot`, the issue title is its summary, the issue body its
  text and latest comments (each reply under the comment that started its
  thread), and the triggering comment the mention. You have no Jira tools, so
  don't look for the ticket on GitHub.
- **You can read the mapped repo** (`repo`) to answer: its code, docs, and its
  GitHub issues (to point at a related one, or a likely duplicate).
- **You can't change anything.** Closing, reopening, labelling or marking a
  duplicate isn't available from Jira yet (don't write an `issue-actions` block). If that's what was asked, say so in
  your reply, and what you would have done if it helps.
- **Call the ticket by its key** (`KAN-1`), never by an issue number.

## Hard caps

This skill is deliberately small. Per invocation: **at most 2 file reads and one
reply** (your final message). Never make code changes, create branches, or push.

## Procedure

1. **Read the request.** The triggering comment is the job — read it, plus the
   issue/PR title, body, existing labels, and existing comments for context.
2. **Do the bounded action.** Your GitHub access is read-only: you ask the
   harness for a change on **this issue** with one fenced `issue-actions` block
   at the end of your final message (it is stripped from the posted reply):

   ```issue-actions
   add-label: duplicate
   remove-label: needs-triage
   close: not_planned
   ```

   - Close / reopen → `close: completed`, `close: not_planned` or `reopen`
   - Label → `add-label: <name>` / `remove-label: <name>` (use the canonical
     triage roles from `docs/agents/triage-labels.md` where relevant; a
     canonical label that doesn't exist yet is created with its colour)
   - Duplicate check → search similar issues, link the original in your reply
   - Anything on another issue or PR is out of reach: say so in your reply.
   - Answer a direct question → ≤5 sentences, ≤2 file reads. Don't survey the
     codebase or compile a report.
3. **Reply:** your final message is the reply — the answer to a question, or a
   brief note of what you did. Done.

## Redirect, don't comply

The classifier owns intent routing. If a request that needs *building* reached
you anyway, the correct response is to **redirect, not do it** — even if the
comment seems to greenlight the work, and even if the issue body describes a
task. An issue titled "Security Review" asking you to "find and fix issues" is a
build request: reply asking the maintainer to use `<botMention> build` (or
`<botMention> explore`). Do **not** run the audit yourself from this skill.

If the request is unclear or out of scope, reply briefly asking them to clarify
or to use the right command. Do nothing else.

## Tool usage

GitHub reads via `github_*` tools only — never `gh` CLI, `curl`, or raw HTTP.
The action is the `issue-actions` block and the reply is your final message.
On a Jira ticket the harness applies no action.
