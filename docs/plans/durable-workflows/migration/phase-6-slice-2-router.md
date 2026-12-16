# Phase 6 slice 2: `on:` triggers, guards, a smaller router, `routes:` retired

Design for slice 2 of [`phase-6-overlay-workflows.md`](phase-6-overlay-workflows.md) (decisions 5 and 6), from a read-only pass over the router on 2026-12-16. Paths are under `apps/server/` unless stated. **Bar: zero e2e history diffs; no behaviour change.**

## Refinements to decisions 5/6 (accepted 2026-12-16)

- **Guards are references, not string names.** Typed, parameterisable (`slackRepoTarget({ missing })` keeps the per-verb text in the workflow), imported by forks from `lastlight-core/workflows`. Each carries a `guardName` for display.
- **`{ command }` is a typed `@bot <verb>` only** (retry, security-review, verify, qa-test, demo today). Classified requests use a separate **`{ intent }`** matcher with surfaces (`in:`), because one intent routes to different workflows per surface (`build` → pr-fix on a PR, build on an issue, refused from Jira). `classification` stays as it is (it teaches the classifier a word); the #164 implicit novel-intent fallback becomes an explicit `{ intent }` matcher. `WELL_KNOWN_INTENTS` / `GITHUB_ONLY_INTENTS` stop being routing inputs.
- **The PR lock queues instead of dropping (the user's call).** Today `runLockDrop` (`src/engine/pr-decisions.ts`) drops a second run on a PR with a run in flight, across workflows. With multi-match, a second PR-scoped workflow matching the same event must **wait in admission until the first finishes, then run**. Never two runs on one PR at once; nothing lost.
- **`routes:` retired outright with a boot error.** Checked 2026-12-16: neither prod overlay (`cliftonc/lastlight-instance`, `nearform/lastlight-nearform`) sets `routes:`.

## Facts that shape it

- The router returns one `Route` (`src/engine/router.ts:45`); `dispatch()` (`src/engine/dispatcher.ts:160–480`) and callers (`src/server.ts:1622,1662,1683`) take one. Multi-match needs a route list and a dispatcher loop.
- `_routeKey` is behavioural: `github.pr_fix` → `handlePrFix` (`dispatcher.ts:440`); `github.issue_build` / `slack.build` → `handleBuild` (`dispatcher.ts:457`); `github.issue_labeled` turns on the stage gate (`src/engine/issue-dispatch.ts:238`). An autonomy-stage build deliberately skips `handleBuild`.
- Context shapes differ per branch and matter (trigger ids, dedup, workspaces): Slack `build` has no `triggerId`; `security-review` gets `{repo, sender, source}`; Slack `review` sets `prNumber = issueNumber`. Reproduce them exactly (a table in `context.ts`); unifying is out of scope.
- Check-outcome precedence (`checks_failed` > `checks_passed` > `checks_settled`) already lives in the connector (`src/connectors/github-webhook.ts:878–918`); the three are exclusive per delivery.
- The engine cannot import core: `WorkflowSpec` is in `packages/workflow-engine/src/durable/define.ts`; core's `EventType` is `src/connectors/types.ts:85`.

## Mapping (router branch → workflow → matcher → guard)

`E` event matcher, `C` typed command, `I` classifier intent. Tier `claim` suppresses normal and fallback intent matchers; `fallback` runs only if nothing else ran or replied.

| Router branch | Workflow | Matcher | Guard |
|---|---|---|---|
| `issue.opened` question | answer | E `issue.opened` | **issueIsQuestion** (`facts.issueIsQuestion()`, memoised per event: one LLM call) |
| `issue.opened` work | issue-triage | E `issue.opened` | **issueIsWork** (`!issueIsQuestion()`, or no enabled workflow declares the issueIsQuestion matcher) |
| `issue.reopened` | issue-triage | E `issue.reopened` | — |
| `issue.labeled` | build / stage target | E `issue.labeled` | **autonomyStage** (first stage whose `enter` matches; `isAutonomousRepo`; runs only when `(stage.workflow \|\| "build") === def.name`; today's two skip reasons; loop guard 1) |
| `pr.opened/synchronize/reopened` | pr-review | E (all three) | — |
| `pr.checks_settled` | pr-review | E | — (mode still enforced by `resolveReviewTrigger` at the gate) |
| `pr.labeled` | pr-review | E | **reviewRequestLabel** (operator ∪ repo label via `resolveRepoPolicy`) |
| `pr.review_requested` | pr-review | E | **requestedFromBot** |
| `pr.checks_failed` | dependabot-ci-fix / pr-fix | E | **dependencyPr** / **notDependencyPr** |
| `pr.checks_passed` | dependabot-pr-merge | E | — |
| comment reporter re-triage | issue-triage | E `comment.created` | **reporterRetriage** (`{mode:"retriage", commentBody}`) |
| `@bot retry` on PR | pr-fix, dependabot-ci-fix | C `retry` `in:["pr"]` | **retryNonDependency** (keeps today's `?? gh.pr_fix` fallback) / **retryDependency** |
| `@bot security-review` / `verify` / `qa-test` / `demo` | same-name | C `in:["issue","pr"]` | — |
| PR comment intent build/review/verify/qa-test/demo | pr-fix / pr-review / … | I `in:["pr"]` | — |
| comment intent dependabot-* | dependabot-* | I `in:["pr","issue"]` | — (preserves a latent bug: issue surface; fix later with a deliberate diff) |
| PR comment other | pr-comment | I `"*"` `in:["pr"]` `tier:"fallback"` | — |
| issue comment on a security-scan summary | security-feedback | I `"*"` `in:["issue"]` `tier:"claim"` | **securityScanSummary** |
| issue comment build/explore/verify/qa-test/demo | same | I `in:["issue"]` | — |
| issue comment other | issue-comment | I `"*"` `in:["issue"]` `tier:"fallback"` | — |
| Slack build / question | build / answer | I `in:["slack"]` | **slackRepoTarget({ noRepo: "skip" })** |
| Slack triage / review / security / verify / qa-test / demo / explore | … | I `in:["slack"]` | **slackRepoTarget({ missing: "<today's text>", requireIssue? })** |
| Slack novel intent | owner | I (default `in` for overlays: `["issue","pr","slack"]`) | **slackRepoOptional** |
| `ticket.labeled` | answer | E | — |
| `ticket.comment` chat/question/status | ticket-comment | I `in:["jira"]` | — |

Global (router code, in order): hold label (`holdRoute`); reply gates (explore-reply on GitHub and Slack); surface gates (Jira ticket+managed repo; GitHub mention → maintainer → `approve`/`reject` with the "PR with no pending gate" exception; Slack `reset`/`status`/`approve`/`reject`); facts (dependency-PR signals, classify+screen in parallel); defaults when nothing matches (Slack → chat; Jira → refusal reply; GitHub → ignore). Bot-loop safety stays in the connector; managed-repo checks stay at ingress and `dispatchWorkflow`. Crons, `/api/run`, admin retry, Slack approval buttons and `/api/chat` dispatch directly and never route.

## Behaviour preservation under "all matching run"

1. answer/triage: one memoised classifier call, complementary guards.
2. checks_failed: complementary guards; dependency PR with ci-fix disabled is ignored.
3. Typed commands: parse one verb (built-ins in today's order: retry, security-review, verify, qa-test, demo; then overlay verbs alphabetically); a matched command skips classify/screen (call counts unchanged).
4. approve/reject stay ahead of commands.
5. One intent per comment; tiers order matches; an overlay intent beats the comment fallback.
6. Slack: a skipping guard lets chat run; a replying guard counts as handled; multiple replies → first in catalog name order.
7. Stage label: only the stage's own workflow fires.
8. Ignore reasons: a single skipped candidate returns its guard's reason verbatim; none → "no workflow reacts to `<type>`".
9. Dispatcher with several routes: transcript wrap and 👀 ack once per event; kill switch, PR state, gate and handler per route; one route takes exactly today's path.

## Types

Engine (`packages/workflow-engine/src/durable/triggers.ts`, exported from `lastlight-workflow-engine/durable`; `on?` on `WorkflowSpec`):

```ts
export type TriggerEventType =
  | "issue.opened" | "issue.reopened" | "issue.labeled"
  | "pr.opened" | "pr.synchronize" | "pr.reopened" | "pr.labeled" | "pr.review_requested"
  | "pr.checks_failed" | "pr.checks_passed" | "pr.checks_settled"
  | "comment.created" | "ticket.labeled";
export type RequestSurface = "issue" | "pr" | "slack" | "jira";
export type GuardVerdict =
  | { run: true; context?: Readonly<Record<string, unknown>> }
  | { run: false; reason: string }
  | { reply: string; once?: string };
export interface TriggerGuard { readonly guardName: string; evaluate(input: never): GuardVerdict | Promise<GuardVerdict>; }
export type TriggerMatcher =
  | { event: TriggerEventType | readonly TriggerEventType[]; label?: string; guard?: TriggerGuard }
  | { command: string; in?: readonly ("issue" | "pr")[]; guard?: TriggerGuard }
  | { intent: string | readonly string[] | "*"; in?: readonly RequestSurface[]; tier?: "claim" | "fallback"; guard?: TriggerGuard };
```

`defineWorkflow` validates: verbs `^[a-z][a-z0-9-]*$`, not `approve`/`reject`; `tier` only on intent matchers; control intents only with `in:["jira"]`. A core type test asserts `TriggerEventType ⊆ EventType`.

Core (`src/workflows/triggers/`, re-exported by `lastlight-core/workflows`): `defineGuard(name, fn)`; `GuardInput = { event, workflow, surface?, intent?, command?: {verb, rest}, deps: {db?, github?, resolveRepoPolicy?}, facts: EventFacts, catalog: { byIntent, hasMatcher(guardName) } }`; `EventFacts` memoises `issueIsQuestion()` and `addsInfo()`; `match.ts` pure `candidates(defs, probe)`; `context.ts` `contextFor(...)` reproducing today's contexts and `_routeKey`s exactly; `Routing = { action: "handlers"; routes: [HandlerRoute, ...] } | reply | ignore`.

## `routes:` retirement

Schema `packages/shared/src/config-types.ts:23`; normalised `src/config/config.ts:2298`; defaults `defaultRouteConfig` (`config.ts:2316`) and `config/default.yaml:1009–1075`. Readers to move onto `on:`: the router, `stageWorkflow` (`config.ts:762` → `stage.workflow || "build"`), `src/workflows/triggers.ts`, `catalog-validate.ts` (route-target validation, `PR_SCOPED_ROUTE_KEYS`), `src/admin/routes.ts` (`ISSUE_DISPATCH_ROUTE_KEYS`, board `isIssueRoutableWorkflow`, `/route-graph` keeping its response shape for `RouterPlayground.tsx`, `/route-test`, the retry `pr_fix` fallback), `workflow-loader.ts:588` (unused param), tests `config.test.ts` / `config-overlay.test.ts`, spec 02/05/06.

Boot error (in `loadConfig` when the overlay `config.yaml` has a top-level `routes`; exit 78):

> `config.yaml: \`routes:\` is no longer supported (#435 Phase 6). Each workflow declares the events and requests it reacts to in its own \`on:\` triggers. To send an event to a different workflow, fork the workflow that should handle it (\`lastlight fork <workflow>\`) and edit its \`on:\`. Remove \`routes:\` from <path>.`

## Risks

1. **Import cycle:** guards must not import `catalog.ts` or the classifier (catalog → built-ins → ports → guards). They get both via `GuardInput`; a test pins it.
2. Classifier call count/order (memoised facts; commands skip classification).
3. Context/`_routeKey` drift (the golden test, 2a).
4. Stage workflows: each enabled `autonomy.stages.*.workflow` must declare `issue.labeled` + autonomyStage; boot error names the matcher to add.
5. Disabling a workflow now removes its matchers instead of failing boot on a dangling route (why issueIsWork and retryNonDependency consult the catalog).
6. Admin board's issue-routable list built from `on:` would include `answer`; acceptable.

## Sub-slices

- **2a** Characterisation test of today's router (`tests/engine/router-golden.test.ts`, ~80 envelopes, stubbed classify/screen/db, snapshot of the exact `Route` + classifier call log). Commit before refactoring.
- **2b** Engine types + `defineWorkflow` shape checks + the `EventType` type test.
- **2c** `defineGuard`, `GuardInput`, `EventFacts`, the built-in guards in the public module; a table test per guard; the import-cycle test.
- **2d** Built-ins declare `on:`; `workflow-triggers-manifest.test.ts`; `validateTriggers` in `catalog-validate.ts`.
- **2e** Router rewrite + dispatcher loop. Golden test green, zero e2e history diffs, `router.test.ts` rewritten against fixture definitions; a multi-match dispatcher test.
- **2f** PR lock queues: a second PR-scoped run parks in admission until the PR's run in flight finishes, then runs (test: two PR-scoped workflows on one `pr.opened`, both run, never overlapping).
- **2g** Retire `routes:` (all readers above, the boot error with a test), docs-sync over spec 02/05/06.
