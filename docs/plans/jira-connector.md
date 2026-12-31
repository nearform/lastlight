# Jira Cloud connector + notifier

Status: **done** — every phase is merged, released in v0.58.0 (December 2026). Follow-ups are their own issues: #637 (Jira actors by account id), #638 (moving a ticket when its build fails), #648 and #649 (duplicate detection, then closing), #661 (evals on a Jira subject). Tracking: https://github.com/nearform/lastlight/issues/501. Paths under `src/`, `config/` and `workflows/` are relative to `apps/server/`.

**What's settled.** The design as merged in #516, the proposals accepted in #529 (§10, §10a, §11), and phases 1a–1c, all merged. Since #565 (v0.45.0) every workflow runs on the durable engine (#435), so phase 2 targets it: §6 and the phase 2 split below were revised for it.

> This replaces the earlier draft (`jira-front-door.md`). That draft mirrored every Jira ticket into a GitHub issue, and its text is still in the body of #501. This design makes the ticket itself the subject of the run, as a Slack thread already is.

## Summary

Jira becomes a **third front door, alongside GitHub issues and Slack**. Someone on a team that tracks work in Jira Cloud can start a workflow from a ticket: triage it, ask a question, or ask for a build. They can answer the run's questions and approval gates from the ticket, and follow progress there. All code work still happens in GitHub: branches, PRs, reviews and pr-fix are unchanged. GitHub issues and Slack keep working exactly as they do today.

A run started from Jira is keyed `jira:{site}:{KEY}`, the way a Slack run is keyed `slack:{team}:{channel}:{thread}`. **No GitHub issue is created.** The PR the build opens links back to the ticket, and the ticket gets remote links and status transitions as the PR moves.

## Decisions (locked)

1. **Jira Cloud only.** Data Center/Server is out of scope: its auth, webhook format and comment body format all differ.
2. **The ticket is the subject.** There is no mirrored GitHub issue and no `jira:KEY` label. The Jira handle lives in the run's `context` / `scratch`.
3. **Auth is an API token, and the webhook is an admin webhook.** A dedicated bot account uses basic auth with an API token, and the webhook is HMAC-signed. Admin webhooks don't expire, so **there is no renewal job**, no OAuth token store, and no new DB table.
4. **Config lives in env and the overlay.** Secrets go in host env, behaviour in the overlay `jira:` block. There is no admin UI.
5. **Opt-in triggers.** A trigger label on the ticket (default `lastlight`), or a comment that mentions the bot on a ticket in a mapped project.
6. **Identity fails closed.** An empty `allowedAccountIds` means *nobody* can trigger. Slack is deliberately the other way round: an empty `SLACK_ALLOWED_USERS` lets everyone in.
7. **The sandbox never gets Jira credentials.** The harness reads the ticket in (context enrichment) and writes results out (notifier, reply). This is the same split Slack uses.
8. **Jira is best effort.** A failed Jira API call is logged at `warn` and skipped. It never fails or stalls a run.

## Non-goals

- Jira Data Center / Server.
- OAuth 3LO, Forge or Connect apps. These could sit behind the same `JiraClient` later if a deployment can't get a site-admin webhook (see the Automation fallback in §2 first).
- Syncing Jira field edits back into a running workflow.
- More than one Jira site per instance in v1.
- Feedback reactions (`feedback_anchors`) on Jira comments.
- Posting to Jira from runs that GitHub or Slack started. A ticket only hears about runs it started, or about PRs that carry its key (§8).

## Where the seams are

What exists today, and what this design leans on. Since #565 (v0.45.0) every workflow runs on the durable engine (#435); the YAML runner still in the tree (`src/workflows/simple.ts`, `resume.ts`) is unreachable and goes with #435's delete. References here name files and symbols rather than lines.

- **Inbound.**
  - The `Connector` / `EventEnvelope` contract (`src/connectors/types.ts`) and `ConnectorRegistry` (`src/connectors/index.ts`) took a new connector with no changes.
  - The Jira connector (`src/connectors/jira/`) mounts its signed webhook on the shared Hono app the way the Slack connector does, and emits its own event types (`ticket.labeled`, `ticket.comment`), so none of the dispatcher's `type === "message"` branches (Slack) or the `MessageBatcher` catch it.
- **Dispatch.** One path for every surface: `dispatchWorkflow` in `startServer` (`src/server.ts`) queues a durable run.
  - The run's trigger id comes from the dispatch context: `jira:{site}:{KEY}` for a ticket, `slack:…` for a Slack thread, else `owner/repo#N`. A `slack:` trigger waives the repo requirement; a Jira run always has its mapped repo.
  - The dispatch context is frozen into the run's template vars, so a port's prompts can read `{{jira.key}}` and the rest. The `jira` handle is stored on the row.
  - The issue side of the checkout (`resolveIssueCheckout`, `src/engine/issue-dispatch.ts`) names the run's branch and docs directory from its issue number, else from its run id.
  - A port that declares `policy.enrichIssueThread` (`build`, `explore`, `pr-fix`) gets the issue's body and thread as `combinedContext` (`enrichIssueThread`).
- **The durable engine** (`src/workflows/durable/`).
  - Each workflow is a TypeScript port (`workflows/*.ts`, registered in `workflows/index.ts`).
  - `bridge.ts` owns a run's lifecycle: admission, parking, and its `onStart` / `onFinish` hooks. `decide` resolves an approval gate and `reply` a reply gate, each by the gate's own id, so a gate resumes whatever the run is keyed on.
  - The router finds a pending reply gate by trigger id (`getPendingReplyGateByTrigger`, for GitHub and Slack), and the dispatcher hands gate responses to the bridge (`handleApprovalResponse`, `handleExploreReply`).
  - Harness-side actions are app effects (`ctx.effect`), as `pr-review` posts its review: the pattern a structured verdict applied to a ticket would use (phase 4).
- **Outbound.**
  - Every message a run posts goes through one resolver: `runSubject` → `transportFor` (`src/notify/`, §10), from `durable/notify.ts`. A new surface needs no durable code.
  - `NotifierTransport` (`src/notify/types.ts`) has `publish`, which edits one status surface in place; `note`; and an optional `noteApproval`. `GitHubTransport` and `SlackTransport` (`src/notify/transports/`) implement all of it; `JiraTransport` only `note` so far.
  - The durable checklist (`durable/checklist.ts`) keeps the run's progress model in `scratch.checklist` and the transport's handles in `scratch.notifier`, so any execution, in any process, edits the same surface.
- **What still breaks without an issue number** (§6):
  - The dispatcher's build path (`handleBuild`) needs an issue number; a Slack build without one falls through to a plain dispatch. Phase 3.
  - The build prompts render `#{{issueNumber}}`, which comes out as `#0` (`Closes #0` in a PR body). Phase 2a.
  - A run with no issue number gets a run-scoped branch and docs directory (`lastlight/<workflow>-<runid8>`): collision-free, but a ticket's re-run can't reuse its branch. Phase 2a.
  - Context enrichment needs an issue number. A Jira run doesn't need it: its event already carries the ticket (see §6, phase 2a).
  - The Jira router has no gate handling, and the connector drops every comment that doesn't mention the bot. Phase 2b (reply gates, with `explore`) and phase 3 (approvals, with `build`).

## Design

### 1. Config and secrets

Host env (secrets; changing them needs a container recreate, not a restart):

| Var | Purpose |
|---|---|
| `JIRA_SITE_URL` | `https://acme.atlassian.net` |
| `JIRA_EMAIL` / `JIRA_API_TOKEN` | Basic auth for the bot account |
| `JIRA_WEBHOOK_SECRET` | HMAC secret for the webhook |

At boot the bot's own `accountId` is read once from `GET /rest/api/3/myself`. It is the loop guard: events the bot authored are dropped.

The overlay `jira:` block goes in `config/default.yaml` and the schema in `src/config/config.ts`. It is inert by default:

```yaml
jira:
  enabled: false
  triggerLabel: lastlight
  allowedAccountIds: []        # Jira accountIds allowed to trigger / comment / approve. EMPTY = nobody.
  projects: {}                 # PROJ: { repo: owner/repo, components: { Backend: owner/api } }
  transitions: {}              # target STATUS names, all optional:
                               #   started: "In Progress"   prOpened: "In Review"   merged: "Done"
  webhook:                     # only if `lastlight jira webhook sync` manages it; set both or neither
    url: null                  # public https URL of /webhooks/jira — the webhook's identity
    name: null                 # what sync calls it on create, e.g. lastlight:<deployment>
```

A ticket's repo is resolved in this order:

1. the ticket's first mapped component, via `projects.PROJ.components`;
2. the project default, `projects.PROJ.repo`.

(An explicit `owner/repo` in the comment was proposed as an override ahead of both. It is not currently implemented: a ticket's runs always use its mapped repo. It could be added later, but it would let anyone on the allowlist aim a ticket's runs at any managed repo, so the scoping needs care; it waits for a specific use case.)

The repo must also pass the existing `requireManagedRepo` / `isManagedRepo` gate. A ticket in an unmapped project is logged and dropped.

`routes.jira` is a new route table next to `routes.github` / `routes.slack`. It is added to `RouteConfig`, `normalizeRoutes` and `defaultRouteConfig` (`src/config/config.ts`) and to the `routes:` block of `config/default.yaml`. The existing test that pins the YAML to the code covers it. (Retired with the whole `routes:` block in #435 Phase 6: Jira routing is now the workflows' `on:` triggers, §5.)

### 2. Webhook registration: an idempotent reconcile, with no renewal

This was expected to be the hard part. Choosing admin webhooks over OAuth makes most of it go away. The registration below is proposed for 1b and implemented in #528 (a draft, not merged).

**Why we don't copy guidemode.** guidemode (`~/work/guidemode/apps/server`) uses OAuth 3LO *dynamic* webhooks:

- Webhooks are registered with `POST /rest/api/3/webhook` and **expire after 30 days**.
- A daily cron (`src/api/services/jira/webhook-maintenance.ts`, called from `src/scheduled.ts:237-256`) calls `PUT /rest/api/3/webhook/refresh` for webhooks within 7 days of expiry.
- This needs rotating refresh tokens held in a DB (`jira_installations`).
- Its failure modes are what we avoid:
  - a failed refresh only logs, so the webhook quietly lapses and a human must re-create it;
  - nothing locks the refresh, so concurrent refreshes race on a rotating token;
  - tokens start out stored in plaintext.

**What we do instead.** Admin webhooks (`/rest/webhooks/1.0/webhook`) don't expire and accept a `secret`. Jira signs each delivery with `X-Hub-Signature: sha256=<hmac>`. Registration becomes a desired-state reconcile from config:

- `lastlight jira webhook sync` is a host-local CLI command, like the `server` commands — it shells into the agent container (the `lastlight-jira` bin in core), run by an admin directly with a transient `JIRA_ADMIN_*` credential that the deployment never stores (see the credential split in the Verified note below). It:
  1. computes the desired webhook:
     - url `jira.webhook.url`;
     - events `jira:issue_created`, `jira:issue_updated`, `comment_created`;
     - JQL `project in ("<KEY>", …)` — mapped keys sorted and quoted (a key can be a JQL reserved word, e.g. `GO`);
     - the secret, from `JIRA_WEBHOOK_SECRET`;
  2. lists the existing webhooks and finds ours by url only (normalised). A webhook at that url is ours whatever it's called, so one made by hand in the Jira UI is adopted; nothing at any other url is ever changed;
  3. plans to create it (named `jira.webhook.name`) or update it, keeping its current name. The plan lists what differs (events, JQL, no secret at all, "Exclude body" ticked in the UI, or a url that matched only after normalising, e.g. a trailing slash). It also plans to delete duplicates at our url;
  4. prints the plan, then asks "Apply these changes? [y/N]" before writing, and prints each write as it lands. `--yes` applies without asking; with no terminal to ask on (a script, or ssh without `-t`) it refuses and points at `--yes`. Verified through `docker compose run`, the way `lastlight` launches it.

  The plan always includes setting the secret from `JIRA_WEBHOOK_SECRET`. Jira never returns the secret, so `sync` can't compare it; instead it always writes it, and says so in the plan, so the overwrite is visible and confirmed rather than silent. There's no "nothing to do" shortcut: a confirmed run always writes the webhook. `sync` never sends an empty secret: it refuses to run when `JIRA_WEBHOOK_SECRET` is empty or only whitespace.

  Setting the secret is an action, not drift. `status` never counts it, so it exits 0 when nothing it can see differs. Drift is only what `status` can see: events, JQL, url, an excluded body, no secret at all (`isSigned: false`), duplicates, a disabled webhook, or a second webhook at our url that Jira lists without an id (it delivers every event again, and only Jira can remove it).

  Running it twice gives one webhook. Running it again after adding a project updates the JQL. Changing the url creates a new webhook; the old one must be deleted in Jira by hand (`status` flags one that still has the configured name). A webhook disabled in Jira is reported, never re-enabled.

- `lastlight jira webhook status` computes the same plan as `sync` (shared code) and writes nothing. It reports drift (missing, stale events/JQL, an inexact url, an excluded body, no secret at all, duplicates, disabled, or an id-less webhook at our url, but never the secret write `sync` always makes) and exits 3 on drift (`lastlight` passes the exit code through).
- The JQL is deliberately *not* filtered on the trigger label. Comment-driven runs must work on tickets that don't carry it, and the connector filters cheaply anyway.
- **`jira.webhook.autoSync` (reconcile at boot) is deferred: the proposal is not to build it in 1b.** Boot only has the scoped runtime token in the container env, which can't manage webhooks, so auto-sync would need a stored admin credential (the constant-admin posture). Keeping it would contradict the default "admin runs it directly, never stored" model, so registration is an explicit operator command. autoSync is a later, opt-in, constant-admin convenience. The inert `jira.webhook.autoSync` key #517 shipped was removed rather than left as a switch that does nothing; an overlay that still sets it gets a "not yet implemented and is ignored" warning at boot. When autoSync is built, remove that warning, and either give it a new key/shape (likely anyway — it'll need its own stored-credential config) or call out in the release notes that a leftover `jira.webhook.autoSync: true` now takes effect.

**Setup guidance** (for §9's www page):

- **One deployment per Jira project.** Two deployments mapping the same project both act on every ticket, and nothing detects it.
- **Give the bot account access to its mapped projects only.** The runtime token isn't project-scoped, so the account's project permissions are the boundary.
- **The admin running `sync` needs site admin** (unavoidable for admin webhooks) but only briefly: a short-lived classic token is enough, supplied at the prompt and never stored. `sync` only ever touches the webhook at this deployment's url.
- **Pick a distinctive webhook name** (e.g. `lastlight:<deployment>`) — `status` flags other webhooks with the same name.

**Fallback when nobody has site admin (phase 6, not built yet):** a Jira Automation rule ("When: issue created/updated/commented → Send web request") posting to the same endpoint with an `X-Lastlight-Secret` header. A project admin can set this up. The connector will accept either form of authentication. An Automation rule doesn't send the webhook payload (no `webhookEvent`, changelog or comment), so this needs a defined body shape the connector can read, not just the header. The www setup page documents both once it lands.

**Verified (December 2026, test board `nearform-test.atlassian.net`, project KAN)** — this resolves both "verify before building" questions (does REST accept `secret`; is `comment_created` rich enough):

- **REST honours `secret`.** A webhook created via `POST /rest/webhooks/1.0/webhook` with a `secret` signs each delivery `X-Hub-Signature: sha256=HMAC-SHA256(rawBody, secret)` — recomputed and matched to the byte. So `sync` can set the secret over REST; no manual UI step. The connector must compute the HMAC over the raw request bytes (a re-serialized body won't match).
- **`comment_created` carries the key, project and author, but not labels.** The payload has `issue.key`, `issue.fields.project.key` and `comment.author.accountId` — enough for the cheap drops (unmapped project, non-allowlisted / own account) with no follow-up `GET`. But it ships a reduced field set (`summary`, `issuetype`, `project`, `assignee`, `priority`, `status`), with no labels, components or description, and the comment body is plain-text v2, not ADF. So label checks (hold / trigger label) and reliable accountId-mention detection need a `getIssue` (v3) enrichment of the survivors, which §3 already does. The label *trigger* rides `jira:issue_updated` + its `changelog`, a separate event.
- **Webhook management needs a Jira-admin account, so `sync` and `status` use an elevated credential, not the least-privilege runtime token.** The admin webhook API is gated on the "Administer Jira" global *permission*, which [scopes do not override](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/). Our scoped runtime token (`read/write:jira-work` + `read:jira-user`, non-admin) 401s "scope does not match" on both the gateway and the site URL. (There is a `manage:jira-webhook` scope, but it's documented for the dynamic webhook API, `/rest/api/3/webhook`, the 30-day one §2 rejects. Whether it reaches the classic `/rest/webhooks/1.0/` API is unconfirmed; we didn't test a scoped token carrying it.) Either way we wouldn't grant the runtime token admin, so registration takes a separate elevated credential, supplied by the operator for the one command and never stored (provisioning creds ≠ runtime creds). `status` is the dry-run sibling of `sync`, not a token-free check.
- **The list shape `sync` relies on:** each item carries a numeric `id` (a create response has only `self`), `enabled` (flips with the UI toggle; a PUT without it keeps the current state), and `isSigned` (the secret itself is never returned, so a *rotated* secret can't be detected — only a missing one). The JQL filter comes back verbatim. Classic API tokens now expire (an expired one 401s "Client must be authenticated").
- **The JQL scopes `comment_created` too, not just issue events.** With `project = KAN`, a comment on a KAN issue was delivered and one on an issue in a second project (SEC) was not. So comments on unmapped projects never reach the endpoint; 1c's project check is defence in depth, not the only filter.

**Reusable from guidemode** (copy and adapt, not a dependency):

- the plain-`fetch` webhook CRUD in `src/api/jira-client.ts`;
- the 429 / `Retry-After` handling in `jiraFetch` (`src/api/services/jira/issues/api.ts:130-185`);
- the ADF→text helpers (`src/api/services/jira/issues/transform.ts:181-219`);
- the reconcile-and-report-orphans approach (`src/api/services/jira/webhook-registrations.ts`).

Its OAuth, tenant, permission and DB layers are not reused.

### 3. Jira client: `src/engine/jira/`

- `client.ts`: `JiraClient` over REST v3, using basic auth and 429 backoff. Methods:
  - `myself`;
  - `getIssue(key)`: summary, description, labels, components, status, and comments;
  - `addComment`, `updateComment`;
  - `getTransitions`, `transition`;
  - `addRemoteLink` (pass a `globalId` so repeat calls upsert);
  - `addLabels`;
  - `listWebhooks`, `createWebhook`, `updateWebhook`, `deleteWebhooks`.
- `adf.ts`: v3 comment bodies must be ADF, not markdown.
  - ADF→markdown, for the ticket body and comments going into the agent's context.
  - A small markdown→ADF converter, for `note()` / `reply()` text. It covers paragraphs, headings, bullet and numbered lists, links, bold and italic, inline code, and code blocks.
  - The status checklist renders **straight from `ProgressModel`**, the same way the Slack transport renders Block Kit. It does not go through markdown.
- It logs through `logger("jira")` and never uses `console.*`.

### 4. Inbound connector: `src/connectors/jira/connector.ts`

`JiraWebhookConnector` mounts `POST /webhooks/jira` on the shared HTTP app. It is wired in `startServer` (`src/server.ts`, extracted from `src/index.ts`) next to the Slack mount, and only when `jira.enabled` is true.

Gates, in order:

1. Verify `X-Hub-Signature` over the raw body. A missing or bad signature gets a 401. (The Automation header joins in phase 6.)
2. Dedup on `X-Atlassian-Webhook-Identifier`, using a bounded in-memory LRU.
3. Drop events from the bot's own `accountId`, from accounts not in `allowedAccountIds`, and from unmapped projects. Each drop gets one `info` log line.

Then the connector emits one of two event types:

- **`ticket.labeled`.** Emitted for `jira:issue_created` carrying the trigger label, or for `jira:issue_updated` whose `changelog` shows the trigger label being *added*. Removing the label does nothing.
- **`ticket.comment`.** Emitted for `comment_created` when the comment mentions the bot anywhere in it: a mention of the bot's account (delivered as `[~accountid:<id>]`) or a typed `@<botName>`. Jira's comment Reply fills in a mention of the comment being answered (verified on the test board), so replying to the bot addresses it. It fills in the author of the comment being replied to, not the thread's: inside a thread, a reply to someone else's comment mentions them, not the bot, and is dropped (verified on the test board). A reply with that mention deleted is deliberately not addressed to the bot and is dropped, as a comment without a mention is on GitHub.
  - From phase 2b, a comment without a mention is also emitted when the ticket has a **pending reply gate**, as GitHub does for `explore`. Not for every active run: an active run takes no input from comments. The connector looks the gate up by trigger id (`hasPendingReplyGate`, wired in `startServer`; a failed lookup counts as no gate). The router then decides whether it's in the waiting run's thread (§5). **Changed after phase 6:** an answer needs the mention too, so this pass-through is gone (see 2b's entry).

  Other comments are dropped before the ticket is read, so people talking on a ticket cost nothing. They still reach a later run as context: each event reads the ticket's latest comments. Comments the bot posted itself are already dropped by the own-account gate.

The envelope:

- `source: "jira"`, with `repo` resolved per §1 and `issueNumber` unset;
- a new optional field `jira?: { site, key, url, accountId, commentId?, threadRootId?, description, comments }`: `description` is the ticket's text, and `comments` its latest 10, oldest first, with `parentId` for a reply (Jira threads are one level deep). They are the reply's context (§10a). `threadRootId` is the triggering comment's thread: its root comment, or the comment itself when it's top-level. The router passes on only `{ key, url, commentId, threadRootId }`, since every context key reaches the skill's prompt and the run row; the ticket's text travels once, as the issue body;
- `title` set to the ticket summary, and `body` to the comment text (or the description, for `ticket.labeled`);
- `sender` set to the Jira display name, and `authorAssociation: "MEMBER"`, since the sender already passed the allowlist;
- `reply` posts a Jira comment.

`EventType` (`src/connectors/types.ts`) gains `ticket.labeled` and `ticket.comment`. Using new types instead of `"message"` keeps every Slack-specific `"message"` branch, and the batcher, from catching Jira events.

### 5. Router

The router's `jira` branch (`routeJiraTicket`, built in 1c) is modelled on the Slack branch of `routeEvent`:

- The trigger id is `jira:{site}:{KEY}`.
- **Pending gates are checked first, before classification.**
  - A pending reply gate is looked up with `getPendingReplyGateByTrigger(triggerId)`, as the Slack branch does. A match routes the comment as the gate's answer.
  - Otherwise an `approve` / `reject` comment is looked up with `getPendingByTrigger(triggerId)` and routed to the approval handler **with the `workflowRunId`**.
- In 1c there were no gates to check: only `answer` and the shared reply process (§10a) were reachable. The reply gate arrived in 2b; approvals in phase 3.
  - **As built (2b):** a pending reply gate routes a comment as its answer only when the comment is in the waiting run's thread (or the run has no thread yet). Otherwise a comment without a mention is ignored. **Since:** the comment must mention the bot too, and the answer is the comment less its leading mention.
- If no gate is pending, the event goes to the workflows whose `on:` triggers name it (#435 Phase 6 retired the `routes.jira.*` table this section first described):
  - `ticket.labeled` runs `answer` (`{ event: "ticket.labeled" }`).
  - `ticket.comment` goes through `classifyComment`. `chat`, `question` and `status` go to the shared reply process (§10a) through `issue-comment`, as on a GitHub issue (read-only on GitHub on a Jira run); Jira has no chat mode. `explore` (2b) goes to `explore`, through its `intent: explore, in: ["jira"]` trigger and the `oneExplorationPerTicket` guard. `build` (phase 3) goes to `build` through its `intent: build, in: ["jira"]` trigger and the `oneBuildPerTicket` guard; a typed `approve` / `reject` is matched before classification (§6).
- **Hold gate** (`holdRoute`): extend it to Jira. A `hold` label on the *ticket* stops Jira-started work, just as the hold label on a GitHub issue does.
- **Disabled-workflow reply** (the admin kill switch in `dispatch`): Jira gets the reply, the same as Slack.
- **Ack reaction** (`ackGithubEvent`): this stays GitHub-only. Jira has no reactions API worth using.
- **Types and filters:**
  - `TriggerActorType` (`src/state/user-store.ts`) has `"jira"` (1c).
  - A run's recorded actor type is `jira` for a Jira trigger (`triggerActorTypeFor`, `src/engine/trigger-actor.ts`; 1c). The dispatcher's other actor-type branches (the build-cycle and approval activity rows) are reached only by builds and approvals from Jira, so they learn about `jira` in phase 3 (builds and their approvals).
  - The admin source filter on `GET /admin/api/feedback/signals` (`src/admin/routes.ts`) is the feedback-signals filter (👍/👎 reactions, from Slack and GitHub only). It accepts `jira` when Jira has a feedback source, which no phase adds yet.

### 6. Runs without a GitHub issue number

This is the core engineering work. Much of what this section first listed is already true on the durable engine, which every workflow runs on since #565; the rest is phase 2.

**Already true on the durable engine:**

- **No issue number is required.** A durable dispatch (`server.ts` `dispatchWorkflow`) keys a Jira run on its `jira:{site}:{KEY}` trigger id; nothing waives anything.
- **Approval resume is generic.** `DurableBridge.decide` is keyed on the approval id, so a gate on a Jira-keyed run resumes like any other (the dispatcher and the dashboard both reach it). The YAML-era plan to generalise `resumeSimpleRun` is moot.
- **Reply gates resume whichever workflow owns them** (`DurableBridge.reply`). `handleExploreReply`'s hard-wired `explore` re-dispatch is YAML-only, and goes with the YAML runner.
- **Gate messages and every other run notice reach the ticket** through `transportFor` (§10).
- **No state migration.** `workflow_runs.trigger_id` is free text, `owner` / `repo` come from the mapped repo, `issue_number` stays null, and the Jira handle lives in `context`.

**Phase 2a: the ticket as a subject** (planned, like 2b and phase 3 below).

- **Subject vars** (`src/workflows/subject-vars.ts`), set at dispatch:
  - `{{subjectRef}}`: `#123`, or `PROJ-123`;
  - `{{subjectLink}}`, the line that ties a PR to its subject: `Closes #123`, or `Jira: [PROJ-123](<url>)` plus a `<!-- lastlight:jira PROJ-123 -->` marker that §8 reads (GitHub can't close a Jira ticket);
  - `{{forSubject}}`: ` for #123` / ` for PROJ-123`, for a commit message inside an `{{#if}}` block, where the template engine can't nest a second one.

  All three are empty with no subject (a Slack-thread build), which also ends that build's `Closes #0`.
- **Prompts.** `pr.md` uses `{{subjectRef}}` and `{{subjectLink}}`; the commit messages in architect, executor, fix, reviewer, re-reviewer, guardrails and pr, and the reviewer verdict heading, name the subject or nothing (`docs: architect plan for PROJ-123`); `guardrails.md`'s "comment on issue #N" is behind `{{#if issueNumber}}`. The other prompts already guard on `{{#if issueNumber}}`.
- **Names.** `resolveRunBranch`, `durableTaskId` and `buildAssetIssueKey` key on the ticket where an issue run keys on its number: branch `lastlight/jira-proj-123`, workspace and build-asset key `jira-proj-123`. So a re-run of the ticket reuses its branch and workspace, as an issue's does. The admin artifact routes derive the same key from the row's trigger id. The `jira-` prefix is also §8's fallback for finding the ticket from a branch.
- **Context: the router's read, not a second one.** GitHub's enrichment exists because a GitHub event carries only its triggering comment, so dispatch fetches the issue and its thread. A Jira event already carries the ticket: the connector reads it and its latest comments for every event, and the router passes that read (screened with the comment) as the run's `body`. So a Jira run's `issueBody` is the ticket and dispatch doesn't re-read it; `buildContextSnapshot` names the ticket and labels its text as the ticket's. (A dispatch-time re-read was tried in 2a and dropped: it fetched and screened the same text twice and moved the ticket out of `issueBody`, which `explore-read.md` renders.)

**Gates from Jira** (the reply gate lands in 2b with `explore`, which is the only workflow with one; approvals in phase 3 with `build`).

- `routeJiraTicket` checks a pending reply gate first (`getPendingReplyGateByTrigger`), then matches `approve` / `reject` before classification and routes them to `approval-response` with the `jira:` trigger id, as GitHub does.
  - **Decided (phase 3): typed commands only, anywhere on the ticket.** As on GitHub, `approve` / `reject [reason]` is the bot's mention directly followed by the verb (Jira's account mention or a typed `@<botName>`), matched exactly, in any comment on the ticket, not only the build's thread. There is at most one pending approval per ticket. Anything else is routed as if no gate were waiting (an `explore` request starts an exploration, a question gets a reply), and the classifier is never asked whether a comment is an approval, so "looks good, go ahead" doesn't approve a plan. (Slack's classified APPROVE intent exists because a Slack message carries no bot mention; Jira follows GitHub.)
- `handleApprovalResponse` finds a Jira gate by that trigger id. `getPendingByTrigger` is narrowed to `approve` gates: today only the order of the router's checks keeps an `approve` from resolving a pending reply gate.
- ~~A comment without a mention passes through when the ticket has a pending reply gate (§4). The connector has no database handle, so it gains a gate lookup.~~ Removed: an answer needs the mention (2b's entry).
- The approval records who answered (`responded_by`, the commenter), and its activity-log row records it as made from Jira (`actorType: jira`, with the approver's name as `actorLogin`), where today a non-Slack decision is labelled `github`. The approver is the Jira display name, as for who starts a Jira run (1c): not unique, and not matched to a dashboard user. Recording the account id instead would change every Jira record, so it is a follow-up, not phase 3.

**Phase 2b: `explore` from Jira**, with the Jira checklist (§7) and its reply gate. `explore-publish.md` gets a Jira arm (no GitHub issue; the spec goes to the ticket). **`build` from Jira is phase 3**, with its approvals and §8's ticket sync: `handleBuild` accepts a ticket (its ack, actor type, and the trigger id passed through), and the route that lets a ticket start a build turns on only once the sync is in.

**Where an exploration talks, and which comments answer it** (2b).

- **Decided: one exploration per thread.** A comment-started exploration lives in the thread under its request (as every reply since 1c), a label-started one (only possible if an operator forks `explore` and `answer` to send the trigger label to `explore`; the built-ins send it to `answer`) in a thread rooted at its checklist comment, which is always the run's first post (if that post fails, the first post that succeeds becomes the root). Only comments in that thread answer it, so an unrelated comment elsewhere on the ticket is never taken as an answer (on GitHub, any comment on the issue is). A later exploration on the same ticket, after one has finished, starts its own new thread when it's asked for at the top level (or by the label); asked for inside an earlier thread, it continues in that thread, since Jira threads are one level deep and a reply goes in its request's thread. Jira's Reply mentions the bot when answering its question, so most answers carry a mention anyway.
- **Decided: one active exploration per ticket, for now.** Asking for another while one is in progress gets a reply pointing at it. The reply-gate lookup (`getPendingReplyGateByTrigger`, shared with GitHub and Slack) returns the ticket's newest waiting gate, and a Jira trigger id is per ticket, not per thread. Allowing several would need a lookup that picks the gate by thread, and run-scoped working docs for an exploration (2a keys a Jira run's docs on its ticket, so in `server` asset mode two would share them); that can come if it's ever needed. (On GitHub a second request while one waits for an answer is taken as that answer, and between questions two can start; there is no working "already running" check.)
- **Decided: the spec goes top-level,** as the deliverable someone scanning the ticket wants. A closing note in the exploration's thread links to it (`?focusedCommentId=<id>`), and the checklist's final edit carries the same link. If the spec can't be posted, the note says so and the run fails at publish.
- **Decided: an answer is screened for prompt injection,** as a mention is, on every surface (GitHub and Slack too, where answers went unscreened before 2b): it goes straight into the run's next agent turn. A flagged answer still goes through, with the screener's warning in front of it (`handleExploreReply`).
- **Decided: read-only GitHub access for a Jira exploration.** Its spec goes to the ticket through the harness, so it needs no GitHub write. One port serves both: each step asks for `issues-write` on GitHub and `read` on a Jira run, through a shared helper (a step's access can only lower the workflow's). A follow-up refactor, right after 2b, applies the same helper to `issue-comment` (retiring `ticket-comment`, a near-copy that existed only because YAML access was per workflow) and to `answer` on Jira.

### 7. Outbound: `src/notify/transports/jira.ts`

- `JiraTransport implements NotifierTransport` (1c built `note`; 2b the checklist):
  - `publish(markdown, model)` creates one checklist comment on the first call and edits it in place after that, with `notifyUsers=false`. Unlike GitHub, Jira emails watchers about a comment edit: on the test board (December 2026) each normal edit was its own entry in the batched email, while edits with `notifyUsers=false` didn't appear at all, and the bot account was allowed to use it. If Jira ever refuses it, the edit is retried without it (noisier, but nothing is lost). The run's final edit, when the bridge's `onFinish` marks it done or failed, is a normal edit, so watchers get one email carrying the finished checklist;
  - `note()` posts a new comment, in the triggering comment's thread when a comment started the run (`threadRootId`, carried on `context.jira` so a resumed or queued run keeps it), and top-level otherwise (the trigger label). Jira's REST API reads `parentId` on every threaded comment but doesn't document it on create; a create with it was verified on the test board (December 2026). In case Jira ever refuses it, a 400 posts the comment top-level instead of losing it;
  - `noteApproval()` posts the approval text: the `{{approvalUrl}}` dashboard link plus "comment `approve` or `reject`";
  - `terminalPing = false`, the same as GitHub: the notifying final edit tells watchers the run finished, so no completion comment is needed. (Slack pings because its edits can't notify; this can be revisited if the final edit, high in a busy thread, proves too easy to miss.)
- `NotifierState` (`src/notify/types.ts`) gains `jiraKey` and `jiraCommentId`, and `jiraThreadRootId`: a run no comment started (the trigger label) has no thread to reply in, so its first post (the checklist comment) becomes the thread root, saved there so a resumed run keeps replying under it.
- **Wiring:** through §10's resolver, not Jira branches next to the Slack ones. Workflows without a checklist, such as `answer`, use the same transport's `note`, so they reply on the ticket too.
- **Boot recovery:** the resolver rebuilds the `JiraTransport` from the stored run and `scratch.notifier`, so a resumed run re-attaches to the same comment instead of posting a second checklist. The durable checklist (`durable/checklist.ts`) already persists the handles there and edits the same surface from any execution, so this needs only the transport.

### 8. Ticket lifecycle: `src/engine/jira/sync.ts`

- **Run start.** A build on a Jira subject moves the ticket to `transitions.started`, and adds a remote link to the run's dashboard page. On the durable engine this hangs off the bridge's `onStart` hook (a run's first admission), where the checklist is seeded.
- **PR lifecycle.**
  - `GitHubWebhookConnector` drops bot-authored PRs (its self-review filter on `pull_request` events, `src/connectors/github-webhook.ts`), and every PR Last Light opens is bot-authored. So it gains an optional `onPullRequestLifecycle(payload)` callback that fires for `pull_request` `opened` / `closed` **before** that filter.
  - `JiraSync` finds the ticket from the `<!-- lastlight:jira KEY -->` marker in the PR body, or from the `lastlight/jira-…` branch prefix if the marker is missing.
  - **Only the bot's own PRs** (decided in review of phase 3): authored by the App's bot login, from a branch in the repo itself, not a fork. The marker and branch name a ticket but prove nothing about who opened the PR, and anyone who can open one on a managed repo could write them; followed regardless, a PR would get Jira writes (a link with its own title, a transition, the closed comment) past `allowedAccountIds`. Every PR Last Light opens is the bot's.
  - **Opened:** add a remote link to the PR, and move the ticket to `transitions.prOpened`.
  - **Merged:** move the ticket to `transitions.merged`. No comment: Jira emails watchers about the status change.
  - **Closed without merging (decided in phase 3):** one comment in the build's thread ("PR #N was closed without merging"; the thread from the ticket's latest build run, as explore's guard finds its thread), so the ticket isn't left looking "In Review" for a PR that no longer exists. No transition: which status it goes back to is the team's call. An optional `transitions.closed` can be added if a team asks.
- **Transitions.** They are configured by *target status name*. `getTransitions` finds a transition from the ticket's current status to that name. If none exists, log at `warn` and skip.
- **What stays GitHub-only.** PR review, pr-fix and review comments stay on GitHub. Jira only hears about these milestones.

### 9. Docs (run the `docs-sync` skill)

- `apps/server/spec/`: the connector, notifier, router and config sections.
- `apps/server/CLAUDE.md`: add `connectors/jira` and `engine/jira` to the architecture tree, and the `JIRA_*` env vars.
- `packages/cli/CLAUDE.md`: `lastlight jira webhook sync|status`.
- A new `apps/www` page for Jira setup:
  1. Create the bot account and its API token.
  2. Set up the webhook with `webhook sync`. (The Automation fallback is added in phase 6.)
  3. Map projects (and optionally components) to repos.
  4. Fill the allowlist.
  5. Set the status names.

### 10. Delivery: one path from a run to its surface (accepted in #529; built in 1c-0b)

**As built (1c-0b).** One resolver now serves fresh dispatch, resume and admission: `runSubject` (`src/notify/run-subject.ts`) and `transportFor` (`src/notify/transport-for.ts`). It encodes **today's** rules, quirks included, pinned by `tests/notify/transport-for.test.ts` (the YAML-era `delivery-characterisation.test.ts` went with the YAML engine in #435; its table was ported). So the subject-versus-requester model below is the *direction*, not yet the behaviour: today a Slack-started run on a GitHub issue posts its plain messages to the Slack thread, not the issue. Moving to the model is a deliberate change to `transport-for.ts`, with the test's QUIRK rows showing exactly what moves.

**The rest of the switch is no longer Jira work.** The structure is what the Jira phases needed, and it's built: one resolver, the run's subject, and `JiraTransport` reached through it. What the model would still change concerns only runs whose requester isn't their subject, which today means Slack-started runs on a GitHub issue or PR (where their messages go, and that a resumed one loses its Slack checklist). A Jira "review PR #12" from a ticket would be the first Jira case, and no phase enables one. So it is off this plan: a Slack behaviour change, to take up on its own if those quirks are ever wanted gone. Two other points below are also direction rather than as built: the transport interface gained no `edit` / `remove` (the queued notice is stored with its surface and acted on through that surface's client, `src/notify/stored-notice.ts`, which 1c extended to Jira), and expiry is still an `if slack` in `admission.ts`, not a declared behaviour.

**Problem (before 1c-0b).** "Where does this run's output go?" was answered in at least four places, each with its own Slack special case:

- fresh dispatch (`dispatchWorkflow`, `src/index.ts`): `slackPost`, else a GitHub `postComment`;
- the checklist next to it: `ghChecklist` / `slackChecklist` pick `GitHubTransport` / `SlackTransport`, with handles in `scratch.notifier`;
- resume (`resumeSimpleRun`, `src/workflows/resume.ts`): `slackPoster` for a `slack:` run, else GitHub callbacks that post only with an issue number; only the GitHub checklist re-attaches;
- admission (`src/workflows/admission.ts`): `postExpiryAck` (Slack poster, else rewrite the GitHub enqueue ack) and `retractQueuedAck` (GitHub `deleteComment`).

There are also two posting systems: `NotifierTransport` for the workflows with `status_checklist: true`, and a bare `postComment` callback for every other workflow (`answer` among them). §7 as written adds Jira as one more branch in each place. This section replaces that with one path.

**Shape.**

- **Subject.** The run's subject is worked out once, by one function, from the dispatch context or the stored run row:
  - `github` (owner, repo, issue or PR number);
  - `slack-thread` (channel, thread);
  - `jira` (site, key).

  This is §6's `context.subject`, introduced here for delivery. §6 later adds what prompts and naming need.
- **Subject and requester are different things.** The **subject** is the work item the run is about: it keys the run and receives its output. The **requester** is where the ask came from, when that's somewhere else, and it is owed only "started" and "done". A Jira ticket plays the role a GitHub issue plays today:

  | Started from | Subject | Requester |
  |---|---|---|
  | a mention on GitHub issue #42 | the issue | (same) |
  | Slack, "build issue #42" | the issue | the Slack thread |
  | Slack, "review PR #12" | the PR | the Slack thread |
  | Slack, a question or explore with no issue | the Slack thread | (same) |
  | a Jira ticket (a mention, or a build in phase 2) | the ticket; a PR it opens is an artefact §8 links back | (same) |
  | a Jira ticket, "review PR #12" (later: no phase enables this yet) | the PR | the ticket |

  Today these are conflated. A Slack review passes no thread trigger id, so it keys on the PR (correctly), but its thread hears only the dispatcher's "Starting… / completed" messages; `slack.answer` and `slack.explore` pass the thread as both. The resolver takes both, and the run stores both.
- **One resolver.** `transportFor(subject)` returns the subject's `NotifierTransport`, and the requester's transport (when there is one) gets the acknowledgements. Fresh dispatch, resume and admission all call it, and nothing else picks a surface.
- **One transport per run, in either of two modes.** The checklist (`publish`) or plain messages (`note`). The mode stays a per-workflow choice (`status_checklist`), never a per-surface one. `postComment` becomes the transport's `note`.
- **What the bare callback does today moves into the transport interface.** The enqueue ack is a message the harness later rewrites or deletes, so `note` returns an optional handle and the interface gains optional `edit(handle, markdown)` and `remove(handle)`. A surface that can't edit or delete leaves them out.
- **Surface quirks stay inside their transport.**
  - Slack: the thread transcript, feedback anchors, the typing indicator.
  - GitHub: comment ids.
  - Jira: markdown → ADF, best-effort posting.

**Per-surface behaviours.** §10 shares *where* output goes, never *what* is posted or how often. A Slack thread is a conversation where messages are cheap; a GitHub issue and a Jira ticket are subjects whose comments notify watchers. Each difference is a property the transport declares or a detail inside one transport, never a branch in shared code:

| Behaviour | GitHub | Slack | Jira | Where it lives |
|---|---|---|---|---|
| Completion ping after an in-place edit | no (the edit and the PR event already notify) | yes (edits are silent) | no | `terminalPing` (exists) |
| Approval prompt | text | buttons | text | optional `noteApproval` (exists) |
| Conversation memory | none | the bot's messages are recorded into the thread's chat history | none | inside `SlackTransport` |
| An expired queued run | rewrite the queued ack in place (no new notification) | post a new message | rewrite in place | a declared expiry behaviour (today an `if slack` in `admission.ts`) |

The table test pins each row per surface, so the refactor can't settle on a lowest common denominator. *What* to say stays outside §10: Slack's dispatcher "Starting… / completed" messages, and the reply to a mention (§10a).

**Not part of this.**

- Inbound routing (the router's per-surface tables).
- The connector's own `envelope.reply`, used by in-process handlers and dispatcher acks. It is already per-surface.
- GitHub reactions.
- Behaviour changes. Slack boot recovery stays on plain messages (`SlackTransport` can edit in place, but recovery doesn't re-attach today). Making it re-attach is a follow-up.

**How it lands.**

1. A refactor with **no behaviour change for GitHub or Slack**. A table test pins each subject kind through fresh dispatch, queued-then-admitted, expiry and restart-resume.
2. Jira is then one `JiraTransport` (the §7 component), reached through the same resolver.

This is phase 1c-0b. It touches the same files as #519 and #525 (`index.ts`, `admission.ts`, `resume.ts`, `dispatcher.ts`), so it waited for both; they have now merged.

### 10a. One reply process for mentions on GitHub and Jira (accepted in #529; built in 1c-0a)

**This changes GitHub workflows.** Two skills and two workflow files change; what GitHub shows should not.

- **Today.** A mention on a GitHub issue runs `issue-comment` (on a PR, `pr-comment`), and its agent posts its own reply through GitHub tools. `answer` works differently: its agent returns its reply and the harness posts it (`on_success: "{{answerResult}}"`), which is how the same `answer` reaches a GitHub issue or a Slack thread. A Jira run can't post for itself, since the sandbox gets no Jira credentials.
- **Proposed.** `issue-comment` and `pr-comment` follow `answer`: the skill makes its final message the reply and doesn't post it, and the workflow posts it through the subject's transport. GitHub and Jira mentions then share one process.
  - GitHub runs keep `issues-write`, so labelling, closing and reopening stay with the agent.
  - On Jira the reply is all there is, until actions arrive through the phase-4 pattern (structured output the harness applies).
- **Condition: GitHub's output doesn't change.** Still a single comment, under the same author as when the agent posted it, pinned by a test.
- **Choices this makes explicit:**
  - a failed run posts a short `on_failure` note (today it posts nothing). An empty final message counts as a failure, so it gets the note too; a killed or terminated run posts nothing.
- **Slack chat stays separate,** deliberately. Slack is a conversation surface whose memory is a session; a GitHub issue or Jira ticket keeps its memory in its comment thread. So a Jira mention needs no chat session: the ticket's latest comments are its context.
- **How it lands.** Phase 1c-0a. It touches no file #519 or #525 changes, so it isn't blocked, and it is the next piece of work.

### 11. Detecting failures that would otherwise be silent

Two credential failures would otherwise look like Jira simply going quiet. Each gets a specific message and a place an operator will see it.

- **The signing secret doesn't match.** Jira never returns the secret (the list API only says `isSigned`), so `sync` and `status` can't tell when the secret in Jira differs from `JIRA_WEBHOOK_SECRET`. Every delivery then fails the signature check and is rejected.
  - The connector counts deliveries rejected for a missing or bad signature, with the time of the last one.
  - It logs at `warn` on the first rejection and then at most once every 15 minutes, naming the fix, so a mismatched webhook can't flood the log.
  - The count is shown in the admin dashboard, from a small endpoint on the Last Light server. `status` runs in a one-off container, so it can't see that server's count; it says where to look instead.
  - The fix: re-run `sync`. Its plan always includes setting the secret from `JIRA_WEBHOOK_SECRET`, and it asks before writing (§2).
  - Optional extra, proposed for discussion, not part of the base design or of 1b: before writing, `sync` could check that its `JIRA_WEBHOOK_SECRET` matches the one the running Last Light server uses (not Jira's, which Jira never reveals), using a challenge and response over the CLI's authenticated API, so neither secret is sent, and refuse on a mismatch. That would catch a stale local secret before it overwrites a working one. Without it, the base design relies on the operator confirming the plan, and on the count above to catch a mistake.
- **Jira rejects the runtime token.** Classic API tokens now expire, and Jira answers an expired, revoked or wrong token (or a wrong `JIRA_EMAIL`) with the same 401, on the site url and the gateway alike (probed on the test board).
  - `JiraClient` turns a 401 into a typed `JiraAuthError`, so callers can tell it from any other failure.
  - It's reported as "Jira rejected the runtime token: it may be expired, revoked or wrong. Check `JIRA_EMAIL` and update `JIRA_API_TOKEN`, issuing a new token if necessary, then recreate the container", logged at `error` once and then at most every 15 minutes, never as a per-run failure.
  - Jira stays best effort (decision 8): runs still don't fail on it.

**How it lands.** The signature count, its dashboard surface and `JiraAuthError` come with the connector in 1c. The confirmation prompt, always setting the secret, and refusing an empty one are changes to 1b's `sync`, in #528.

## Phasing (one PR each)

**Design §1–§11 (with §10a) are *components*; phases 1a–6 (including 1c-0a and 1c-0b) are *PRs*.** One phase pulls from several sections, so "§2" is a slice of phase 1, not "phase 2". The original phase 1 bundled the whole reply-only path into one PR; it's split below. ✅ means merged. ⬜ means not merged, whether or not a PR exists.

- **1a. Foundations** — client (§3), ADF, config (§1). ✅ **#517 (merged).**
- **1b. Webhook registration (§2).** The pure reconcile and the `lastlight jira webhook sync|status` CLI: independent tooling that registers and reconciles the admin webhook from config. ✅ **#528 (merged).**
- **1c-0a. One reply process (§10a).** `issue-comment` and `pr-comment` return their reply for the harness to post, as `answer` does. A GitHub-only change. ✅ **#533 (merged).**
- **1c-0b. One delivery path (§10).** The subject and `transportFor` refactor, GitHub and Slack only, preserving today's behaviour bar the differences below. ✅ **#536 (merged).** It encodes today's rules (see §10's "As built"). Deliberate differences: a non-number issue number from an untyped `/api/run` or `/api/build` context no longer gets a GitHub poster, matching the rest of the run; and a `slack:` run's GitHub queued notice (left when Slack was unconfigured at enqueue) is now deleted on admission and rewritten on expiry instead of going stale.
- **1c. Inbound reply path.** ✅ **#556 (merged)**; `ticket-comment` ported to the durable engine in #560.
  - **Scope:** the connector (§4), the `/webhooks/jira` route, the router branch (§5), and a `JiraTransport` reached through §10's resolver, so replies land on the ticket, including after a queue or a restart. A mention that asks or discusses (`chat` / `question` / `status`) gets one reply from the shared reply process (§10a), with the ticket's text and latest comments as its context. The trigger label runs `answer`, as a newly opened question issue does (its "Researching…" comment, then the answer). Any other ask gets a "not available from Jira yet" comment, and there's no dispatcher "Starting…" comment.
  - **Depends on:** 1c-0a and 1c-0b. Not on §6: `answer` already tolerates a missing issue number, and the reply process gets the ticket as its context.
  - **The skill, as built:** `issue-comment` is subject-aware (a `jira` value in the context means a Jira ticket: answer from the ticket text, decline close / label / de-dupe), and Jira mentions run it through **`ticket-comment`**, a thin workflow with read-only GitHub access, so the GitHub actions are out of reach rather than merely discouraged. `routes.jira.ticket_comment` points there; the inert `routes.jira.chat` that shipped with 1a is gone. `issue-answer` handles a Jira ticket too. (After 2b, `ticket-comment` was folded into `issue-comment`, which is read-only on GitHub on a Jira run through the same helper as `explore`.)
  - **Also in 1c:** a queued Jira run's "queued" notice is deleted on admission and rewritten on expiry, as on GitHub (#244), since the stored notice now records its surface; a resumed Jira run re-reads its ticket; and a queued run keeps its triggering comment, which fixes queued GitHub `issue-comment` / `pr-comment` mentions too, which ran without it.
  - **Why this shape:** Jira is modelled on GitHub rather than Slack, without copying it. A ticket, like an issue, is a subject whose comments notify watchers, while Slack messages are cheap. It isn't GitHub either (the sandbox gets no Jira credentials). Earlier drafts leaned on Slack only because Slack was the first surface with no issue number.
- **2. Runs without an issue number (§6), on the durable engine.** Two PRs:
  - **2a. The ticket as a subject.** Subject vars, prompts, ticket-keyed names, the ticket as the run's context (§6). Turns on no new Jira flow. ✅ **#575 (merged).**
  - **2b. `explore` from Jira**, with the Jira checklist (§7) and its reply gate: a comment without a mention reaching a pending gate, and where the exploration talks (§6). Its publish step posts the spec to the ticket instead of creating a GitHub issue. It runs read-only on GitHub (§6). Also in 2b, beyond Jira: answers to a reply gate are screened for prompt injection on every surface (§6). ✅ **#596 (merged).**
    - **Changed since:** on Jira, an answer to the exploration's question must mention the bot, like every comment, and the connector's pass-through for unmentioned comments while a gate waits is gone. Jira pre-fills the mention in a reply to the bot, so a reply that removed it is deliberate (talking to someone else), the rule triage's reporter re-triage adopted in phase 4. It also makes the admin webhook and phase 6's Automation flows (whose comment flow sends only mentioned comments) behave alike. The answer is the comment less its leading mention.

  The checklist and the gates were first PRs of their own, ahead of the flows. They moved into the flows that use them: nothing on Jira can reach a gate or show a checklist until `explore` or `build` can run, and the questions they raise (threading, which comments answer) are questions about those flows. `explore` comes first because it opens no PR, so it needs nothing from phase 3.

  §10's switch to the subject/requester model is not in phase 2: every flow phase 2 turns on has the ticket as both subject and requester. (Nor in any later phase: it is a Slack behaviour change, now off this plan; see §10's "As built".)
- **3. `build` from Jira, with the ticket lifecycle (§8). One PR.** A build from a ticket opens a PR, and the ticket should follow it, so the two ship together. About 300 lines of product code: the Jira client calls (`getTransitions`, `transition`, `addRemoteLink`, an upsert by `globalId`), the bridge's `onStart` hook, the ticket marker and the `jira-` branch already exist. ✅ **#611 (merged).**
  - **`build` from a ticket:** its `on:` gains `{ intent: "build", in: ["jira"] }`. A ticket has no issue number, so its build takes the dispatcher's generic path, as `explore` from Jira does, not `handleBuild` (which needs one and adds a GitHub issue fetch, a 🚀 / "Starting…" ack and a `build-cycle` record a ticket doesn't need). **No extra acknowledgement:** the checklist comment, which appears as the build starts and emails watchers, is the ack (decided), as for an exploration.
  - **One build per ticket at a time, by a guard (decided).** Nothing existing provides it: the PR run lock covers only PR-scoped workflows, the build gate's in-flight check only autonomy-stage builds, and the dispatcher's generic "already running" check (`db.executions.isRunning`) never matches a durable run. And `build`'s `per-target-recreate` workspace means a second run deletes the first one's checkout. So `build`'s Jira trigger gets the one-per-ticket guard `explore`'s has, generalised to "one active run of this workflow per ticket" and shared by both: a second request gets a reply pointing at the running build's thread. (GitHub issues have the same gap today, two `@bot build` comments on one issue; that is a separate fix, outside phase 3.)
  - **Its approvals:** `approve` / `reject` as typed commands anywhere on the ticket (§6, decided), `getPendingByTrigger` narrowed to `approve` gates, and the approval's activity-log row recorded as made from Jira (`actorType: jira`, with the approver's name; §6). The gate message's "`{{botMention}} approve`" already works on Jira (the connector takes a typed `@<botName>` as a mention).
  - **§8's sync:** the ticket's transitions on run start, PR opened and PR merged, a remote link to the run and to the PR, and a comment when the PR is closed without merging.

  One PR rather than two (a "route off" PR, then the sync with the route): the route, the approvals and the sync land together, so no Jira build goes out without the sync and nothing needs switching on later.
  - **As built:** `explore`'s guard became a factory (`onePerTicket`) naming each workflow's guard (`oneExplorationPerTicket`, unchanged and still public, and `oneBuildPerTicket`); `JiraSync` (`src/engine/jira/sync.ts`) is fed by the durable boot's `ticketSync` hook (after the checklist starts, so the build's thread exists) and the GitHub connector's `onPullRequestLifecycle` (beside the board hook, above the filters). The `jira-build` e2e scenario runs it end to end against FakeJira's board workflow. ⬜
- **4. Jira triage.** `ticket.labeled` goes to a triage variant (taking the event in `answer`'s place) whose agent returns a structured verdict. The harness applies that verdict as Jira labels and a comment, so the sandbox still gets no Jira credentials. On the durable engine the variant is a port, and applying the verdict is an app effect (`ctx.effect`), as `pr-review` posts its review. Until this phase lands, `answer` takes `ticket.labeled`: it assesses the ticket and replies. One PR. ✅ **#647 (merged).**
  - **One `issue-triage` for issues and tickets, not a second Jira workflow** (decided), as `issue-comment` handles both since 2b. GitHub triage already has the shape the design asked for: a read-only turn returns a verdict (an `issue-actions` block and the comment text), and the harness applies it (`ISSUE_ACTIONS_EFFECT`). The workflow and the skill check `isJiraRun` at three points, and share everything else (the triage decisions, the sign-off check, the label vocabulary):
    1. what the turn is given: the ticket's context instead of the issue's number and labels;
    2. how the verdict is applied: a Jira effect (labels added and removed, and one comment in the ticket's thread, through the client) instead of `ISSUE_ACTIONS_EFFECT`;
    3. the skill's "On a Jira ticket" section: no closing, no duplicate search, no category labels.

    The turn is read-only on GitHub, through the helper `explore` and `issue-comment` use.
  - **The trigger label always runs triage** (decided, as designed): `ticket.labeled` moves from `answer` to `issue-triage`. No question / work split like GitHub's `issue.opened` (which sends a question issue to `answer`), weighed and declined: someone filing a Jira ticket usually has a piece of work in mind. With the label on triage, nothing on Jira reaches `answer`; a trigger for it can be added if there's demand. A question asked in a mention gets `issue-comment`'s reply, as a question in a comment on a GitHub issue does.
  - **Re-triage on request** (decided): a mention classified `triage` always runs triage, whatever the ticket's labels or history. Adding the label again also runs it (it's the label being added), but the docs present the mention as the way to ask again.
  - **Re-triage on the reporter's answer** (decided), GitHub's reporter re-triage on Jira's terms: a reply in the latest triage's thread, while the ticket has `needs-info` and no build has started, runs triage again, ahead of classification. Jira pre-fills the bot's mention in a reply, so a reply keeping it is answering the bot; one that removed it is deliberate (talking to someone else) and is ignored, as every unmentioned comment is. A reply that asks something back re-triages too: triage keeps `needs-info` and answers it in its comment. A label-started triage's top-level comment is saved as the run's thread root (`scratch.notifier.jiraThreadRootId`), as a label-started run's first post is.
  - **One triage per ticket at a time** (decided): `oneTriagePerTicket`, from the `onePerTicket` factory. A label and a mention arriving together would otherwise post two triages.
  - **What triage may change on a ticket** (decided): the canonical **state** labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`, `duplicate`), added and removed, and one comment. Never the trigger label (adding it would run triage again), and no category labels: the ticket's **issue type** is its category, and triage leaves it alone, saying in its comment if it looks wrong. Jira labels drive nothing else in Last Light, so there is no stage or hold label to protect.
  - **The ticket's context gains its labels, issue type, priority and status** (the design's answer to "should priority or issue type feed triage?": into the context, nothing more). Triage needs the labels to replace a superseded state label.
  - **Not in v1, each a follow-up:**
    - **Closing.** GitHub triage closes duplicates and invalid reports; on Jira that's a workflow transition, which differs per project. A duplicate or invalid ticket gets its label and a comment, and a person closes it. An optional configured close status could come later.
    - **Duplicate detection.** The sandbox can't search Jira. The harness could search the project for similar tickets and pass the closest in as context, but what to search, how many, and the extra call per triage need deciding first.
    - **Changing the issue type**, even on request: how it works depends on how the board is set up.
- **5. Docs (§9).** The spec, the dev guide and the CLI guide were kept current phase by phase; this phase adds the site's `/docs/jira` setup page (and Jira on the configuration, CLI and home pages). ✅ **#644 (merged).**
- **6. Automation fallback (§2).** For sites where nobody can run `sync`: accept `X-Lastlight-Secret`, define the body an Automation rule sends and teach the connector to read it, and document the rule setup. Verify on the test board. One PR. ✅ **#652 (merged).**
  - **Who it's for:** a team whose Jira site admins won't register a webhook (often central IT), but whose lead is a project admin. Project admins can create Automation rules in their own project; a rule's "Send web request" action posts to `/webhooks/jira`. Automation is only the inbound path: everything Last Light does back to the ticket still goes through the bot account's API token.
  - **Either way in** (decided): the route accepts a valid `X-Hub-Signature` (the admin webhook) or an `X-Lastlight-Secret` header equal to `JIRA_WEBHOOK_SECRET` (compared in constant time); neither is a 401, counted like a bad signature. One secret for both: Automation can't sign a body, so the header carries the secret itself, and a leaked secret forges either form anyway. Each delivery logs which way it came in.
  - **The rule's body mirrors the webhook payload** (decided): the fields the connector reads (`webhookEvent`, `user`, `issue.id` / `key` / `fields.project.key`, `comment.id` / `body` / `author` / `updated`, and a `changelog` with the labels' before and after), filled from smart values. The screening and dedupe then read it unchanged: one parser.
  - **Two flows** (Atlassian renamed Automation rules to *flows* in 2026; a flow has one trigger). Verified on the test board, December 2026:
    - **the trigger label:** *Field value changed* on Labels, change type *Value added*, for the Create and Edit operations, which covers a ticket created with the label and the label added later (no separate *Work item created* flow). Optional conditions skip edits that don't add the label: `{{fieldChange.fromString}}` doesn't match, and `{{fieldChange.toString}}` matches, a regular expression for the trigger label as a whole label (`labelRegex`). Not "contains": a look-alike label already on the ticket (`old-lastlight`) would make the flow skip a real addition, silently. The labels come as displayed on create (`[lastlight]`) and space-separated on edit; the connector reads both;
    - **comments:** *Work item commented*, only comments that mention the bot (`{{comment.body}}` contains `[~accountid:<bot>]`). A comment without the mention is deliberate (Jira adds the mention to a reply to the bot), so it isn't for Last Light, and every flow run uses Automation steps (usage is counted in steps since December 2026). The admin webhook follows the same rule, an exploration's answer included (#653), so both ways in behave alike.
    - Both flows: the condition *User who triggered the event is not* the bot account, so the bot's own comments and label edits don't use steps.
  - **`lastlight jira automation`** prints the two flows with the deployment's values filled in (the bot's account id, which Jira's condition editor can't look up, the URL, the trigger label), from `engine/jira/automation-flows.ts`, the same bodies the e2e sends. It uses only the runtime token (`myself`) and writes nothing. `lastlight jira webhook sync|status` are unchanged: they manage admin webhooks only.
  - **Debugging a flow:** a *Log action* with the same body shows what it sends (the editor's "validate" has no event, so `{{initiator}}` and `{{fieldChange}}` come out empty there); Last Light's "Dropped Jira event" reason includes the labels change it saw.

## Acceptance criteria

All met as of v0.58.0, each covered by the tests of the phase that built it. Two describe states later phases replaced: "any other ask gets 'not available from Jira yet'" (phases 2–4 made those asks available) and, under Manual verification, "label → answer reply" (the label starts triage since phase 4).

- [x] A webhook with a missing or bad signature returns 401. A repeated delivery id is a no-op.
- [x] Events from non-allowlisted accounts, from the bot's own account, and from unmapped projects are dropped with a log line. An empty allowlist triggers nothing.
- [x] Adding the trigger label starts exactly one run keyed `jira:{site}:{KEY}`. Re-labelling while that run is active starts no second run.
- [x] An allowlisted "@last-light what does X do?" comment is answered on the ticket.
- [x] In 1c, any other ask from a ticket (build, explore, review…) gets one "not available from Jira yet" comment.
- [x] A Jira run that is queued at the concurrency cap, or caught by a restart, still replies on its ticket.
- [x] A mention on a GitHub issue or PR still gets exactly one reply from the bot, under the same author, now posted by the harness (1c-0a). A failed run posts a short note.
- [x] Every subject kind delivers through `transportFor` on fresh dispatch, queued-then-admitted, expiry and restart-resume, with GitHub and Slack behaviour unchanged (1c-0b).
- [x] "@last-light build this" opens a PR in the mapped repo:
  - its branch is `lastlight/jira-…` and its title includes the key;
  - its body links the ticket;
  - no GitHub issue is created, and the text `Closes #0` appears nowhere.
- [x] `approve` / `reject` comments on the ticket resume or fail the gated run. Approving from the dashboard also resumes it. (A Slack-keyed gated run already resumes, since #519 and the durable engine.)
- [x] While `explore` is waiting for an answer to its question, a reply in its thread from an allowlisted person, mentioning the bot, is taken as that answer. (Originally "even if it doesn't mention the bot"; changed, see 2b's entry.)
- [x] The checklist is **one** Jira comment, edited in place, and it survives a server restart mid-run. Only its final edit (done or failed) emails watchers; there is no separate completion comment.
- [x] A build moves the ticket to `started`. Opening the PR adds a remote link and moves the ticket to `prOpened`. Merging moves it to `merged`. A missing transition is logged and skipped.
- [x] A hold label on the ticket stops Jira-started work.
- [x] Running `lastlight jira webhook sync` twice leaves exactly one webhook. After a project is added to config, it updates the JQL. `status` reports drift.
- [x] A Jira outage never fails or stalls a run.
- [x] Deliveries rejected for a bad signature are counted, logged at `warn` (rate-limited) and shown in the dashboard. Re-running `sync` fixes a mismatch.
- [x] A rejected runtime token is reported once (rate-limited) with what to check, not as a per-run failure.
- [x] `jira.enabled: false` (the default) mounts no route and makes no Jira API call.
- [x] GitHub-issue and Slack flows behave exactly as before. The existing suites pass.

## Tests

Tests check mechanism, not prompt wording.

- **Connector:**
  - HMAC verification (and the Automation header, phase 6);
  - delivery-id dedup;
  - label *added* detection from the `changelog`;
  - own-account and allowlist gates;
  - repo-resolution precedence;
  - envelope shape for both event types.
- **Router:**
  - pending gates are checked before classification;
  - approve carries the `workflowRunId`;
  - the hold gate applies to Jira;
  - the disabled-workflow reply;
  - a ticket ask with no 1c route gets the "not available from Jira yet" reply.
- **Reply process (§10a):** `issue-comment` / `pr-comment` output is posted once by the harness, under the same author; a failed run, including one whose final message is empty, posts a short note. On a Jira run `issue-comment` (and `answer`) run with read-only GitHub access.
- **Silent failures (§11):** the bad-signature count and its rate-limited warning; a 401 becoming `JiraAuthError`; `sync` always setting the secret and showing it in the plan; `status` exiting 0 on a healthy webhook although `sync`'s plan includes the secret; refusing an empty or whitespace-only secret; the prompt (yes, no, Enter defaults to no, no terminal refuses, `--yes`).
- **Delivery (§10):** the table test, with each subject kind through fresh dispatch, queued-then-admitted, expiry and restart-resume; `transportFor` for each subject and requester; each row of the per-surface behaviours table.
- **Dispatch and gates:**
  - the build path accepts a Jira subject;
  - a ticket's name, workspace and asset key come from its key, and the dashboard's artifact routes find them;
  - `approve` / `reject` on a ticket reaches the gate by its `jira:` trigger id and resumes through `DurableBridge.decide`;
  - an `approve` never resolves a pending reply gate;
  - a comment without a mention reaches a pending reply gate, and is dropped when there is none.
- **Prompt variables:** `subjectRef` / `subjectLink` / `forSubject` for each kind of subject.
- **`JiraTransport`:** create then update with `notifyUsers=false`, a normal final edit, a retried normal edit when Jira refuses `notifyUsers=false`, and the handle persisting so resume re-attaches.
- **Webhook reconcile:** the computed diff for create, update, delete-duplicate and no-op, tested against a fake client.
- **ADF:**
  - snapshots for the checklist model;
  - markdown→ADF;
  - ADF→markdown, including mention nodes.
- **`JiraSync`:**
  - transition lookup by name, and a missing transition doing nothing;
  - finding the key from the marker and from the branch;
  - the lifecycle callback firing for bot-authored PRs.

**Evals: a follow-up, outside these phases** (#661). What an agent does with the skill instructions is eval territory, not unit-test territory: that a Jira mention is answered from the ticket context, that close / label / de-dupe are declined on a Jira ticket, and that `issue-comment` / `pr-comment` replies come back as the final message since 1c-0a. The eval harness has no case for either the harness-posted comment reply (its adaptation was dropped from 1c-0a) or a Jira subject. Until it does, the test-board run under Manual verification is where that behaviour is checked.

## Manual verification

1. Run `pnpm dev` behind a tunnel, with a Jira Cloud test site and a scratch repo mapped to a test project.
2. Run `lastlight jira webhook sync`, confirm the prompt, and check there's one webhook. Run it again and check the plan shows nothing to change except setting the secret.
3. Walk the acceptance criteria:
   1. label → answer reply;
   2. "@last-light build this" → checklist comment and `In Progress`;
   3. approve from Jira → PR, `In Review` and a remote link;
   4. merge → `Done`;
   5. a non-allowlisted comment is ignored.
4. Restart the server mid-build and confirm the checklist comment is edited, not duplicated, and that only its final edit sends watchers an email.
5. Release, deploy to drizby (the canary), and only then to nearform.

## Open questions

- Should closing the ticket in Jira cancel an active run? (Proposed: no in v1, just log it.) Still open; today nothing happens, as proposed.
- ~~Should Jira priority or issue type feed triage?~~ Answered in phase 4: they go into the ticket's context (with its labels and status), nothing more.
- ~~How should the bot be mentioned: a real Jira user mention (an ADF mention node with the bot's accountId), a plain-text prefix, or both?~~ Answered: both are accepted inbound, and the bot's own messages name it with a real mention of its Jira account (#639).
- Is one Jira site per instance enough? (Proposed: yes for v1. The `site` is already in the trigger id, so more than one can come later.) One site, as proposed.
- What should a build with no issue or ticket behind it do? A Slack `build owner/repo: …` with no issue number runs today, with only the Slack message as its spec and nothing a PR can reference afterwards. (Proposed, not for phase 2: ask whether to create an issue first.) Related: such builds share the trigger id `owner/repo`, so two at once on the same repo are deduplicated against each other.
