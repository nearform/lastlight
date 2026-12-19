# Threat model: Last Light
<!-- threat-model-format: 1 -->

## System
Last Light is a self-hosted GitHub-maintenance agent (pnpm + Turborepo monorepo). A Node harness (`apps/server`, published as `lastlight-core`) receives GitHub, Slack and Jira webhooks and admin dashboard/API/CLI requests, runs durable workflows (triage, PR review, fix, build, answer, explore, verify, ...) and writes back to GitHub with downscoped GitHub App installation tokens. Each agent phase runs the coding agent `agentic-pi` inside a per-phase sandbox: docker sibling containers behind a DNS sinkhole, an SNI firewall and an optional model-key gateway (production), or kubernetes Pods with a CiliumNetworkPolicy. The operator runs it with Docker Compose behind Caddy TLS on a dedicated host; the harness holds the App private key, model keys and the state DB, and mounts the host Docker socket. Published packages: `lastlight` (CLI), `lastlight-core`, `lastlight-workflow-engine`, `lastlight-shared`, `lastlight-code-facts`, `lastlight-evals`, `agentic-pi`. Does not ship in a production deployment: `apps/evals` (eval harness), `apps/www` (static docs site, deployed separately), tests under `**/tests/**`, the gondolin and none sandbox backends (local development and evals only; Source: owner decision 2026-12).

Deployment facts (Source: owner decision 2026-12 unless marked):
- The docker sandbox backend is the production backend and the intended default.
- One instance can serve several GitHub App installations (several accounts/orgs = tenants) on one host.
- `/webhooks/*` and the admin dashboard/API are internet-facing behind Caddy TLS; the harness listens on 127.0.0.1 only (`apps/server/docker-compose.yml`).
- The dashboard/API requires login: GitHub OAuth restricted to an org, Slack OIDC restricted to a workspace, or a password. With none configured it refuses every request; `LASTLIGHT_AUTH_DISABLED=true` is for local development only.
- A maintainer gate (OWNER/MEMBER/COLLABORATOR) decides who can start work from GitHub comments. Slack messages do not pass this gate; `SLACK_ALLOWED_USERS` restricts them (empty = everyone in the workspace).
- Dependency service containers are off by default. Telemetry is off by default (from `/security`).
- Protecting the default branch of every managed repo, so that a human merges bot PRs, is the recommended configuration. Last Light cannot enforce it, so reviewers must not assume it: a finding that depends on branch protection states whether it holds without protection. Source: owner decision 2026-12.

## Principals
Least trusted first.
- P1 Internet: anyone who can reach the Caddy endpoint. Controls: HTTP requests to `/webhooks/*`, `/admin/*`, `/api/*`, `/health`, public artifact URLs. Trusted for: nothing.
- P2 Issue/comment/PR author, including fork PR authors. Controls: issue and PR titles and bodies, comments, labels they can set, branch names, every file in a PR head (lockfiles, manifests, `.lastlight/` files, `AGENTS.md`/`CLAUDE.md`, symlinks, git metadata in a checkout). Trusted for: nothing; starting @mention work only if GitHub reports OWNER/MEMBER/COLLABORATOR.
- P3 Web content: pages, search results and package contents the agent fetches. Controls: tool results fed to the agent. Trusted for: nothing.
- P4 The sandboxed agent, assumed prompt-injected and hostile. Controls: everything it can write in its workspace (files, symlinks, `.git/`, harvested docs, review JSON, notes), its stdout/transcript, its tool-call arguments, network requests from the sandbox, the minted token it holds for the phase. Trusted for: nothing beyond its own workspace and its phase's token scope.
- P5 Another tenant: runs of another installation or repo on the same host. Controls: everything P2/P4 control, within their own runs. Trusted for: nothing outside their own repos.
- P6 Slack and Jira users. Controls: messages, slash/button actions, Jira ticket text. Trusted for: starting workflows and resolving approvals when allowed by `SLACK_ALLOWED_USERS` (Slack) or the Jira project mapping. Source: owner decision 2026-12.
- P7 Logged-in dashboard user. Controls: admin API requests. Trusted for: viewing runs/transcripts, cancelling and retrying runs, resolving approvals, managing repo approval. Any logged-in dashboard user may see every managed repo's runs and transcripts; `teamVisibility` only filters list views and fails open by design. Source: owner decision 2026-12.
- P8 Operator. Controls: `instance/` overlay (config.yaml, workflows, prompts, secrets), compose profiles, `sandbox.egress.allowHosts`, `unrestrictedEgress` in overlay workflows. Trusted for: everything on the host.
- P9 Repo admins of managed repos. Controls: the default-branch `.lastlight/` layer within `repoConfig` bounds, App installation scope, branch protection. Trusted for: their own repos' config.

## Assets
- A1 Host and harness integrity: code execution in the harness, host file read/write, the Docker socket (= root on the host).
- A2 Harness secrets: GitHub App private key, webhook/signing secrets, `ADMIN_SECRET`, OAuth client secrets, model provider keys, the state DB.
- A3 Per-phase GitHub installation tokens and the write access they carry on managed repos.
- A4 Tenant separation: one installation's/repo's code, transcripts, caches, artifacts and tokens kept from another.
- A5 Integrity of what lands on GitHub: bot approvals, merges, signed commits, review verdicts.
- A6 Private source code and transcripts (sent only to GitHub and the configured model provider).
- A7 Model-provider spend and host capacity.
- A8 Release artifacts: npm packages, GHCR images, the docs and evals sites.

## Wanted
- W1 A sandboxed or prompt-injected agent (P4) causes an effect on the host or harness beyond its workspace: host file read/write (including via symlinks or git metadata it leaves for host-side code), code execution in the harness, reaching A2. Where: S6, S7, S3, S11. Why: the harness is the trust root of the host. Source: owner decision 2026-12.
- W2 Crossing the tenant/repo boundary: one installation's or repo's run reads, affects or obtains credentials for another's (tokens, workspaces, caches, artifacts, transcripts, approvals). Where: S4, S6, S7, S11, S3. Why: one host serves several installations. Source: owner decision 2026-12.
- W3 Bypassing the sandbox egress policy (strict allowlist) or exfiltrating credentials from a sandbox (model keys, tokens beyond their phase). Where: S7, S8. Why: the allowlist is the structural data-loss control. Source: owner decision 2026-12.
- W4 Unauthenticated or stale access to the admin API/dashboard, or an OAuth/login path admitting someone outside the configured org/workspace. Where: S2, S3. Why: the dashboard exposes transcripts, controls and approvals. Source: owner decision 2026-12.
- W5 A PR author (P2) getting unreviewed code to carry the bot's approval or to be merged by the bot. Where: S9, S4, S8. Why: an approval or merge is taken as a human-grade signal. Source: owner decision 2026-12.
- W6 Untrusted text (P2, P3, P6, a repo's own `AGENTS.md`/`CLAUDE.md`) reaching agent prompts outside the untrusted-content wrapper in a way that grants authority: choosing a workflow, a tool profile, egress mode, approval state, or overriding `security.md`/`rules.md`. Where: S5, S1, S10. Why: prompt injection is assumed. Source: owner decision 2026-12.
- W7 Release/publish pipeline compromise: a PR or dependency obtaining publish rights or secrets for npm, GHCR, the Cloudflare site deploys or the AWS deploy role. Where: S12. Why: every deployment pulls these artifacts. Source: owner decision 2026-12.

## Not wanted
- N1 Network reachability between concurrent docker sandboxes on the same host: sandboxes of one egress mode share a network (`sandbox-strict` or `sandbox-open`), so a sandbox can reach its neighbours and the dependency service containers and forwarders (off by default) another run started in its own namespace. Reason: accepted risk; services are off by default, hold test data, and this is documented on `/security`. Source: owner decision 2026-12.
- N2 One repo poisoning the package download cache of another repo of the same GitHub owner. Reason: accepted risk; the cache is intended to be shared per owner. Source: owner decision 2026-12. (Cross-owner cache effects stay under W2.)
- N3 Replay of a captured, validly signed webhook delivery after a harness restart or more than 24 h later. Reason: accepted risk; the delivery dedup cache (I45) is in memory and time-bounded. Source: owner decision 2026-12.
- N4 A removed password user keeping access until their current 12 h token expires. Reason: accepted design; tokens are stateless with no per-user revocation (a refresh re-checks OAuth identities, and revoke-all ends every session). Source: owner decision 2026-12.
- N5 Anything that requires the gondolin or none sandbox backend in a deployment, or the kubernetes backend without Cilium. Reason: dev-only backends, or documented as unfiltered on `/security`. Source: owner decision 2026-12.
- N6 A repository's own `AGENTS.md`/`CLAUDE.md` being loaded as agent context. Reason: intended feature; the content is still untrusted and authority escalation through it stays under W6. Source: owner decision 2026-12.
- N7 Denial of service that needs a logged-in dashboard user (P7) or the operator (P8), and missing hardening headers on internal-only endpoints. Reason: trusted principal. Source: owner decision 2026-12.
- N8 A logged-in dashboard user seeing runs of repos outside their GitHub teams. Reason: team visibility is a view filter, not access control (issue #169). Source: owner decision 2026-12.
- N9 Slack sign-in matched by workspace domain, where a renamed workspace's freed domain could be claimed by another workspace. Reason: accepted risk; operators may configure the team id instead. Source: owner decision 2026-12.

## Validation
- V1 A finding names the least-trusted principal that sends the input (P1..P9), the entry point (route, webhook event, file in a PR head, agent tool call or workspace file), the path through the code to the operation, and the control that is missing. Source: owner decision 2026-12.
- V2 A sandbox finding states the backend. Severity reflects the docker production deployment (`sandbox.backend: docker`, compose stack from `apps/server/docker-compose.yml`), not gondolin/none. Source: owner decision 2026-12.
- V3 A finding that depends on a deployment setting states it (for example `unrestrictedEgress` on a step, `sandbox.egress.allowHosts`, `providers.<name>.sandboxGateway`, the `model-gateway` compose profile, `repoConfig.allowKeys`, `managedRepos`/`requireRepoApproval`, `SLACK_ALLOWED_USERS`, `LASTLIGHT_AUTH_DISABLED`). Source: owner decision 2026-12.
- V4 For W1-W3 findings assume P4 controls the full workspace and every byte of agent output; a finding does not need a working prompt injection, only the agent-side action.
- V5 Check with `pnpm check` from the repo root (lint, typecheck incl. `scripts/lint-import-boundaries.mjs`, build, tests). Sandbox/host-git guards have tests under `apps/server/tests/sandbox/`. Source: owner decision 2026-12.

## Surfaces
### S1 Webhook ingress (GitHub, Slack, Jira) and routing
- paths: `apps/server/src/connectors/**`, `apps/server/src/engine/router.ts`, `apps/server/src/engine/trigger-actor.ts`, `apps/server/src/engine/event-shim.ts`
- reached by: P1, P2, P6
- input: raw webhook bodies and headers; after signature checks, issue/PR/comment text, author association, labels, sender, installation and repository fields; Slack events and interactive payloads; Jira events.
- invariants:
  - I1 A GitHub delivery is rejected unless `x-hub-signature-256` matches an HMAC-SHA256 of the raw body (constant-time) before the body is parsed. Enforced: `apps/server/src/connectors/github-webhook.ts` `verifySignature`.
  - I2 A Slack webhook event or interaction is rejected unless its signing-secret signature verifies and its timestamp is within 300 s. Enforced: `apps/server/src/connectors/slack/connector.ts` `verifySlackSignature`.
  - I3 A Jira delivery is rejected unless its `x-hub-signature` HMAC verifies (constant-time). Enforced: `apps/server/src/connectors/jira/connector.ts` `verifyJiraSignature`.
  - I4 A delivery for a repository that is not managed is dropped before normalization. Enforced: `apps/server/src/connectors/github-webhook.ts` (`isManagedRepo` from `apps/server/src/managed-repos.ts`).
  - I5 Every GitHub @mention path, including approve/reject, requires OWNER/MEMBER/COLLABORATOR author association. Enforced: `apps/server/src/engine/router.ts` `MAINTAINER_ROLES` check.
  - I6 Slack button clicks are subject to the same `SLACK_ALLOWED_USERS` allowlist as messages. Enforced: `apps/server/src/connectors/slack/connector.ts` `isAllowedUser`.
  - I45 Every webhook route refuses a body over its byte cap (413) while reading it, before it is buffered whole or hashed for the signature check. After the check, a GitHub delivery whose `X-GitHub-Delivery` id OR sha256 of the signed body was handled in the last 24 h is answered 200 and dropped; an unhandled delivery (non-2xx, throw) is forgotten under both keys. Jira events are deduped on signed fields. Enforced: `apps/server/src/connectors/webhook-ingress.ts` `webhookBodyLimit`, `ReplayCache.checkAndMarkAny`; `apps/server/src/connectors/github-webhook.ts` (`replayKeys`); `apps/server/src/connectors/jira/connector.ts`.
- sinks: workflow dispatch, approval resolution, installation directory updates (`getInstallationDirectory().note`), managed-repo list updates.

### S2 Admin API, dashboard and `/api/*` auth
- paths: `apps/server/src/admin/**`, `apps/server/src/server.ts`, `apps/server/src/engine/mcp-oauth.ts`, `apps/server/src/engine/oauth.ts`, `apps/server/dashboard/src/**`
- reached by: P1, P7, P8
- input: bearer tokens (`Authorization` header only; no `?token=` is read anywhere), one-time SSE stream tickets (`?ticket=`), one-time login codes (OAuth return and CLI handoff), login passwords, OAuth callback `code`/`state`, JSON bodies to control routes (cancel, retry, approvals, managed repos, workflow toggles, containers).
- invariants:
  - I7 Every `/admin/api/*` and `/api/*` route runs `authMiddleware`; the unauthenticated set is an exact-path list (health, login, token refresh, OAuth authorize/callback, login-code exchange), never a suffix match. Enforced: `apps/server/src/admin/auth.ts` `authMiddleware`, `isPublicAdminPath`.
  - I8 With no login method configured the API refuses every request; open access needs explicit `LASTLIGHT_AUTH_DISABLED`. Enforced: `apps/server/src/admin/auth.ts` `resolveAuthMode`.
  - I9 Session tokens are HMAC-signed (constant-time compare) with a key derived from `ADMIN_SECRET`, bound to `ADMIN_PASSWORD` for password logins; they live 12 h (`TOKEN_TTL_SECONDS`) and never past a 30-day session ceiling (`SESSION_MAX_AGE_SECONDS`). Every use requires the token's login method to be configured now and its epoch to match the current session epoch (revoke-all replaces it). Refresh accepts a token at most 7 days expired and re-checks GitHub org membership or the Slack user, failing closed. Enforced: `apps/server/src/admin/auth.ts` `TokenKeys`, `signingKey`, `claimsHold`, `verifyToken`, `verifyTokenForRefresh`; `apps/server/src/admin/session-recheck.ts`.
  - I10 GitHub OAuth login checks the `state` cookie and confirms org membership via the GitHub API before minting a token. Enforced: `apps/server/src/admin/routes.ts` `/oauth/github/callback` handler.
  - I11 Password login compares with `timingSafeEqual`; request bodies are capped. Enforced: `apps/server/src/admin/routes.ts` `/login`, `bodyLimit` with `ADMIN_API_MAX_BODY_BYTES`.
  - I43 A session token never travels in a URL: `authMiddleware` reads only the `Authorization` header, an SSE stream opens with a single-use 60 s ticket bound to the issuing session, and the OAuth return and CLI login handoff carry a single-use 60 s code redeemed by POST with the nonce it was bound to. Enforced: `apps/server/src/admin/auth.ts` `authMiddleware`, `apps/server/src/admin/one-time-codes.ts`, `apps/server/src/admin/routes.ts` `/stream-ticket`, `/auth/login-code`, `/auth/exchange`.
  - I46 Dashboard Markdown (transcripts, artifacts) renders raw HTML as text, loads no remote image (only this origin's artifact routes render inline), keeps only http(s)/mailto/relative link targets with harness-set `rel`/`target`, then passes DOMPurify with no style, forms or embedded documents. Enforced: `apps/server/dashboard/src/timeline/markdown.ts` `markdownToHtml`, `isSafeHref`, `isOwnArtifactImage`, `MARKDOWN_PURIFY_CONFIG`, `renderMarkdown`.
- sinks: transcripts and logs (A6), run cancel/retry, approval resolution, managed-repo approval, container deletion via the Docker socket.

### S3 Public artifact and media route
- paths: `apps/server/src/admin/index.ts`, `apps/server/src/admin/artifact-url.ts`, `apps/server/src/admin/artifact-visibility.ts`, `apps/server/src/state/build-assets.ts`, `apps/server/src/sandbox/artifact-store.ts`, `apps/server/src/sandbox/artifact-backend.ts`
- reached by: P1 (reads), P4 (writes what is harvested into the store)
- input: `:owner/:repo/:key/:doc` URL segments, `Range` header; file contents and names the agent wrote under its handoff directory.
- invariants:
  - I12 The unauthenticated route serves media MIME types only; text handoff docs stay behind auth. Enforced: `apps/server/src/admin/index.ts` `binaryMimeForArtifact`.
  - I44 The unauthenticated route serves a file only with a valid `?sig=` (HMAC-SHA256 over the decoded owner/repo/key/doc, key derived from `ADMIN_SECRET`), else 404; the harness signs only URLs under the posting run's own `artifactBaseUrl`. One exception keeps comments posted before signing rendering: a request with NO `sig` is served when the repo is managed and GitHub reports it public. An unmanaged repo is refused before any GitHub call; a private or internal repo, a failed lookup or no GitHub client is a 404 (fail closed); a present but wrong `sig` is a 404 even on a public repo. Lookups are cached per repo (10 min, failures 1 min, bounded) and coalesced. Enforced: `apps/server/src/admin/artifact-url.ts`, `apps/server/src/admin/artifact-visibility.ts` `createUnsignedArtifactGate`, `apps/server/src/admin/index.ts`, `apps/server/src/workflows/durable/boot.ts` `notify`.
  - I13 Every owner/repo/key/doc segment is validated against traversal before a path is built. Enforced: `apps/server/src/state/build-assets.ts` `assertSafeSegment`.
- sinks: host file reads (`BuildAssetStore.readBuffer`), host copies (`stageInto`, `harvestFrom`, `harvestChangedFrom`).

### S4 Workflow dispatch, admission and approval
- paths: `apps/server/src/workflows/*.ts`, `apps/server/src/workflows/triggers/**`, `apps/server/src/workflows/handlers/**`, `apps/server/src/engine/dispatcher.ts`, `apps/server/src/engine/*-dispatch.ts`, `apps/server/src/engine/pr-decisions.ts`, `apps/server/src/engine/pr-state.ts`, `apps/server/src/managed-repos.ts`, `apps/server/src/managed-repo-approvals.ts`, `apps/server/src/engine/api-run-context.ts`, `apps/server/src/cron/**`, `apps/server/workflows/*.ts`
- reached by: P2, P6, P7 (and P1 only through S1/S2)
- input: trigger context (repo, issue/PR number, labels, comment body, sender), PR state (fork, head SHA, head ref), approval responses.
- invariants:
  - I14 Every trigger path (webhook, router, cron, `/api/*`, resume) refuses a context naming an unmanaged repo. Enforced: `apps/server/src/server.ts` `dispatchWorkflow` (`unmanagedReposInContext`).
  - I15 A fork PR's head is fetched by `refs/pull/<n>/head` rather than as an origin branch. Enforced: `apps/server/src/engine/pr-dispatch.ts` (`prState.isFork` → `headFetchRef`).
  - I16 Approval gates are composed from workflow, overlay and repo layers in one place. Enforced: `apps/server/src/workflows/run-approval.ts` `composeRunApproval`.
  - I59 Runs anyone can start from an issue (`answer` from a new question; `issue-triage` from a new or reopened issue or a reporter's re-triage comment) are capped per author and per repo per hour (`answerLimits`, `triageLimits`); the check and the reservation are one synchronous step after the counts are read, so a burst of events cannot all pass one count, and a failed count still limits on the process's own reservations. Enforced: `apps/server/src/workflows/triggers/run-limits.ts` `RunRateLimiter.reserve`; `apps/server/src/workflows/triggers/guards.ts` `issueIsQuestion`, `issueIsWork`, `issueRunLimited`, `reporterRetriage`.
  - I60 A paused explore run's reply gate takes a GitHub comment only from the issue's author or a maintainer (`MAINTAINER_ROLES`); anyone else's comment routes as usual and leaves the gate waiting. Enforced: `apps/server/src/engine/router.ts` `routeComment` (`mayAnswerGate`).
  - I47 A `POST /api/run` caller's context is cut to an allowlist of plain keys before any gate reads it, so it cannot set harness markers (`_prState`, `_autonomous`, `_autonomyGates`, `taskId`, `piConfig`, …). Enforced: `apps/server/src/engine/api-run-context.ts` `API_RUN_CONTEXT_KEYS`, `externalRunContext`; `apps/server/src/server.ts`.
- sinks: starting agent phases with write profiles, resolving approvals, the `dependabot-pr-merge` workflow.

### S5 Agent prompt assembly from untrusted text
- paths: `apps/server/src/workflows/run-setup.ts`, `apps/server/src/engine/screen/**`, `apps/server/src/engine/chat/**`, `apps/server/workflows/prompts/**`, `apps/server/agent-context/**`, `apps/server/skills/**`, `packages/workflow-engine/src/**`, `apps/server/src/engine/github/profiles.ts`
- reached by: P2, P3, P6
- input: issue/PR titles and bodies, comments, thread history, Jira tickets, Slack messages, template variables.
- invariants:
  - I17 Text wrapped as untrusted has any embedded open/close markers neutralized first. Enforced: `apps/server/src/engine/screen/screen.ts` `wrapUntrusted`.
  - I18 The context snapshot wraps the triggering comment, issue body/thread and Jira ticket text. Enforced: `apps/server/src/workflows/run-setup.ts` `buildContextSnapshot`.
  - I19 Comments flagged by the injection screener carry a warning prefix. Enforced: `apps/server/src/engine/router.ts` (`flagPrefix` from `screen.ts`).
  - I20 A skill-only step lists only the run vars named in `context`, never unwrapped copies of user text. Enforced: `packages/workflow-engine/src/durable/context.ts` `AgentStepOptions.context`.
  - I21 Text inside untrusted blocks cannot enable or block a runtime choice keyed on prompt contents. Enforced: `apps/server/src/engine/executors/orchestrator.ts` `withoutUntrustedBlocks`.
  - I48 The agent-prompt renderer wraps every `{{key}}` value as untrusted unless the key is classified trusted (and its value passes that key's format check) or harness-composed (its builder wraps the untrusted parts); a CI test fails on any prompt var left unclassified. Enforced: `apps/server/src/engine/screen/prompt-vars.ts` `PROMPT_VARS`, `renderPromptValue`, `renderPrompt`; `packages/workflow-engine/src/core/templates.ts` `renderTemplate` (`value` hook); `apps/server/tests/engine/prompt-vars.test.ts`.
- sinks: the agent prompt and its system context (`agentContextFor`).

### S6 Host-side handling of the agent workspace
- paths: `apps/server/src/sandbox/host-git.ts`, `apps/server/src/sandbox/agent-fs.ts`, `apps/server/src/sandbox/workspace-state.ts`, `apps/server/src/sandbox/sandbox.ts`, `apps/server/src/sandbox/index.ts`, `apps/server/src/workflows/durable/**`, `apps/server/src/engine/executors/**`, `apps/server/src/engine/agent-executor.ts`, `apps/server/src/engine/fix-*.ts`, `apps/server/src/engine/pr-notes.ts`, `apps/server/src/engine/claude-code/**`, `apps/server/src/storage/**`
- reached by: P4, P2 (repo contents)
- input: workspace tree after a phase (files, symlinks, `.git/` config/hooks/attributes, notes journals, review/verdict JSON, handoff docs), agent stdout.
- invariants:
  - I22 Every host `git` invocation runs with hooks, fsmonitor, `ext::`, submodule recursion, credential helpers and signing programs disabled, system/global config off, and a minimal env without harness credentials. Enforced: `apps/server/src/sandbox/host-git.ts` `hostGit`, `hostGitAsync`, `HOST_GIT_SAFE_ARGS` (guarded by `apps/server/tests/sandbox/host-git-guard.test.ts`).
  - I23 Before credentialed host git on an agent-touched checkout, `.git/config` is rewritten from a template, hooks emptied, attributes dropped, and a non-directory `.git` refused. Enforced: `apps/server/src/sandbox/host-git.ts` `sanitizeAgentGitDir`.
  - I24 Host code reads, writes, copies, lists or removes under an agent-writable root (workspace, checkout, `.git/`) only through `agent-fs`: the relative path is validated per segment, no component from the root down may be a symlink, a leaf is opened `O_NOFOLLOW|O_NONBLOCK` and accepted only as a regular, singly-linked file by `fstat`, its real path must be inside the root, reads are byte-capped and writes replace by rename. A guard test fails when a listed module (fix-harvest, publish-notes, executors, post-review and the other review handlers, build-assets, checkpoint, workspace provisioning and reaping, docker) calls raw `fs` on a workspace path without a recorded exception. Enforced: `apps/server/src/sandbox/agent-fs.ts` `readAgentFile`, `writeAgentFile`, `ensureAgentDir`, `copyAgentTree`, `walkAgentFiles`, `removeAgentPath`; `apps/server/tests/sandbox/agent-fs-guard.test.ts`.
  - I25 Checkpoints read the checkout's `.lastlight/` docs through that walk (a symlinked `.lastlight` or subdirectory is skipped, never followed), and host staging directories (skill and extension bundles, `.git/info`) replace a symlink or file at their path instead of writing through it. Enforced: `apps/server/src/workflows/durable/checkpoint.ts` `readArtifacts`; `apps/server/src/engine/executors/shared.ts` (`ensureAgentDir` with `replace: true`).
  - I49 What the harness records about a workspace (the run marker, checkpoint manifests) lives in `<sandboxes>-harness/<taskId>/`, a sibling of the sandboxes root that no backend mounts and no taskId can name; legacy in-workspace copies are read once through `agent-fs`, then removed. Enforced: `apps/server/src/sandbox/workspace-state.ts` `workspaceStateDir`, `readRunMarker`, `writeRunMarker`, `readManifestText`.
  - I50 The composed persona and rules (`agent-context`) reach the agent as text (a `run()` option in process, the stdin frame on container backends) and are never written into the workspace, so a checkout's files cannot replace them. Enforced: `apps/server/src/sandbox/stdin-secrets.ts` `StdinFrame.agentContext`, `agentStdin`; `packages/agentic-pi/src/agent-context.ts` `withAgentContext`.
- sinks: host filesystem writes/reads in the data volume, host git with credentials, blob store writes, GitHub publish.

### S7 Sandbox provisioning and egress (docker, kubernetes)
- paths: `apps/server/src/sandbox/**`, `apps/server/src/security/**`, `apps/server/docker-compose.yml`, `apps/server/sandbox*.Dockerfile`, `apps/server/deploy/sandbox-entrypoint.sh`, `apps/server/deploy/k8s/**`
- reached by: P4, P2 (code run by installs/tests), P5
- input: anything the agent executes; DNS queries and TLS connections from the sandbox; files in shared cache volumes.
- invariants:
  - I26 A docker sandbox mounts only its own workspace subpath, its owner's package download cache (one volume per GitHub owner) and its repo's toolchain cache (one per repo); a fork PR or a repo-less phase gets neither cache. It runs with a memory cap and `--memory-swap` equal to it, `--pids-limit`, `--cap-drop ALL` plus only the entrypoint's CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID, and `no-new-privileges`, and joins its egress mode's network with that network's sinkhole as its DNS. Enforced: `apps/server/src/sandbox/docker.ts` `DockerSandbox.create`, `sandboxHardeningArgs`, `pkgCacheVolume`, `repoCacheVolume`, `sandboxNetworkFor`, `sandboxDnsFor`; `apps/server/src/sandbox/index.ts` `pkgCacheFor`, `repoCacheFor`.
  - I27 A strict sandbox sits on a network with no open firewall: the two sandbox networks (`sandbox-strict` 172.30.1.0/24, `sandbox-open` 172.30.2.0/24) are `internal: true`; sandboxes take addresses only from each `.128/25`, never a sidecar's static IP; the open DNS/firewall pair is on `sandbox-open` only; only the collector and the model gateway are on both. Enforced: `apps/server/docker-compose.yml` `networks`; `apps/server/src/sandbox/sandbox-networks.ts` `SANDBOX_NETWORKS`, `sandboxEgressMode`.
  - I28 Strict DNS answers only allowlisted names (to the strict firewall) and NXDOMAINs the rest; the strict firewall tunnels only allowlisted SNI. Enforced: `apps/server/src/sandbox/egress-firewall-config.ts` `renderCorefileStrict`, `renderNginxStrictConf`.
  - I29 Open-mode DNS never resolves cloud metadata names, and the open firewall's njs guard resolves every SNI itself over DNS-over-HTTPS (the resolver URL is configurable, https only, validated at load), refuses a destination in any reserved range (private, loopback, link-local, CGNAT, …), whether an IP-literal SNI or a resolved address, and connects only to the address it checked; the kubernetes open policy excepts the same ranges. Enforced: `apps/server/src/config/config.ts` (`openResolverUrl`); `apps/server/src/sandbox/egress-firewall-config.ts` `OPEN_MODE_HARD_DENY`, `renderCorefileOpen`, `renderNginxOpenConf`, `renderEgressOpenGuardJs`; `apps/server/src/sandbox/reserved-ranges.ts`; `apps/server/src/sandbox/k8s/egress-policy.ts`.
  - I30 Operator allowlist entries are rejected at startup if wildcard, IP, localhost or a metadata name; providers behind the gateway leave the strict list. Enforced: `apps/server/src/sandbox/egress-allowlist.ts` `parseOperatorAllowHosts`, `dockerSandboxAllowlist`.
  - I31 With `sandboxGateway`, the sandbox holds only the placeholder key and the gateway forwards model paths only. Enforced: `apps/server/src/sandbox/model-gateway.ts` `applyModelGateway`, `renderModelGatewayConf`.
  - I32 Model keys reach the agent process over stdin, not env or argv; every minted token and known secret is registered for redaction. Enforced: `apps/server/src/sandbox/stdin-secrets.ts` `agentStdin`; `apps/server/src/security/secret-redaction.ts` `registerSecret`.
  - I51 The agent event stream is pinned to one session: the first record's session id fixes the transcript file and `executions.session_id`, and a later record naming another session is dropped; output lines are length-bounded. Enforced: `apps/server/src/sandbox/sandbox.ts` `parseLine`; `apps/server/src/sandbox/line-splitter.ts`.
- sinks: the Docker socket, shared volumes, firewall sidecars, the model gateway, the OTel collector on the sandbox network.

### S8 agentic-pi tools (GitHub, web search, file search, MCP)
- paths: `packages/agentic-pi/src/**`
- reached by: P4, P3
- input: tool-call arguments (owner, repo, PR number, file paths, merge method, review event), fetched web content, the project directory.
- invariants:
  - I33 The GitHub tools registered for a phase are exactly the profile's set; no profile has a tool that submits a pull request review; merge, publish and file-write tools exist only in `repo-write`, and the merge tools act only on the run's bound PR (or one the turn opened). Tool schemas are closed and only named API parameters are forwarded. Enforced: `packages/agentic-pi/src/extensions/github/profiles.ts` `PROFILE_TOOLS`; `packages/agentic-pi/src/extensions/github/index.ts`; `packages/agentic-pi/src/extensions/github/merge-targets.ts` `parseMergeTargets`; `packages/agentic-pi/src/extensions/github/tools.ts` (`mergeTargets`); `apps/server/src/engine/agent-executor.ts` (`MERGE_TARGETS_ENV` from `boundPullNumber`).
  - I34 The project directory is treated as untrusted unless the caller says otherwise. Enforced: `packages/agentic-pi/src/runner.ts`.
- sinks: GitHub API writes (reviews, merges, commits), web fetches, the model call.

### S9 PR review pipeline and code-facts
- paths: `apps/server/workflows/pr-review.ts`, `apps/server/src/workflows/handlers/post-review.ts`, `apps/server/src/workflows/handlers/review-guard.ts`, `apps/server/src/workflows/handlers/review-record.ts`, `apps/server/src/engine/github/review-*.ts`, `apps/server/src/engine/review-*.ts`, `apps/server/src/engine/generated-paths.ts`, `apps/server/src/engine/lockfile-delta.ts`, `packages/code-facts/src/**`
- reached by: P2, P4
- input: PR diff and head files, review JSON and verdicts written by the agent, code-facts output over attacker files.
- invariants:
  - I35 A review document's APPROVE is downgraded when any verdict axis fails. Enforced: `apps/server/src/workflows/handlers/post-review.ts` (`worstAxis` from `apps/server/src/engine/github/review-poster.ts`).
  - I52 Only the harness posts a formal review. pr-review's agent and bash steps hold `read` access; the run records the bot's reviews at start, and before posting lists them again: one that is neither in that baseline nor in the state-DB review record (written with an intent before each post and the id after) is logged, dismissed where GitHub allows, and fails the run. Enforced: `apps/server/src/workflows/handlers/review-guard.ts` `reviewGuardBaseline`, `dismissUnpostedReviews`; `apps/server/src/workflows/handlers/review-record.ts`; `apps/server/src/state/activity-store.ts` (`review.intent`, `review.post`).
  - I53 A prior review carries over to a new head only when the reviewed SHA is an ancestor of it (compare status `ahead`), every changed path matches a full-path generated glob and none is CI config, a script, a Dockerfile, a Makefile or install config; an APPROVE carries a lockfile change only when every changed resolved URL stays on an origin the base lockfile used and every changed package also changed in a `package.json` in the delta. Enforced: `apps/server/src/engine/github/github.ts` `getChangedPathsBetween`; `apps/server/src/engine/generated-paths.ts` `isGeneratedPath`, `isNeverGeneratedPath`, `hasMaterialChange`; `apps/server/src/engine/lockfile-delta.ts` `verifyLockfileDelta`; `apps/server/src/engine/pr-state.ts`.
  - I54 code-facts runs installs and `npm pack` with scripts, pnpmfiles and package-manager switching off, and typechecks with its vendored compiler unless the tree is marked trusted. Enforced: `packages/code-facts/src/prepare.ts` (`ignoreScripts`, `trustTree`); `packages/code-facts/src/deps.ts`.
- sinks: review posting by the harness (`post-review`), check runs, the review record.

### S10 Repository config loading (`.lastlight/`, `lastlight.yml`)
- paths: `apps/server/src/config/**`, `packages/shared/src/repo-config-schema.ts`, `packages/shared/src/untrusted-yaml.ts`, `packages/shared/src/config-types.ts`, `apps/server/src/workflows/repo-run-config.ts`, `apps/server/src/workflows/overlay/**`
- reached by: P9, P2 (only if their content reaches the default branch), P8 (overlay)
- input: YAML and asset files from a repo's default branch; overlay files.
- invariants:
  - I36 The repo layer is fetched from the default branch only, never a PR head. Enforced: `apps/server/src/config/repo-config.ts` `fetchRepoLayer`.
  - I37 The repo layer is bounded (bytes, file count), limited to allowed keys, and cannot contribute workflows. Enforced: `packages/shared/src/repo-config-schema.ts` `REPO_CONFIG_MAX_BYTES`, `REPO_CONFIG_MAX_FILES`, `DEFAULT_REPO_CONFIG_ALLOW_KEYS`, `sanitizeRepoConfigLayer`, `sanitizeRepoFiles`, `isRepoWorkflowPath`.
  - I55 YAML from a repository (the `.lastlight/` layer, a PR's lockfiles) is parsed with an alias-expansion cap, so an alias bomb fails the parse instead of the harness. Enforced: `packages/shared/src/untrusted-yaml.ts` `parseUntrustedYaml`, `UNTRUSTED_YAML_MAX_ALIAS_NODES`; callers `packages/shared/src/repo-config-schema.ts`, `apps/server/src/engine/lockfile-delta.ts`.
- sinks: approval gates, budgets, agent-context files, prompts.

### S11 GitHub token minting and write-back
- paths: `apps/server/src/engine/github/**`, `apps/server/src/engine/agent-executor.ts`, `apps/server/src/sandbox/git-http-auth.ts`
- reached by: P4 (holds the token), P5
- input: run owner/repo, workflow `policy.gitAccess` profile.
- invariants:
  - I38 Each phase's token is minted against the installation of the run's owner, scoped to the single run repo and to the profile's permissions; a phase that names no repository gets no GitHub credential at all (never an installation-wide token). The App token is revoked (`DELETE /installation/token`) when the phase ends, however it ends (success, failure, abort or cancel), after host publish; an operator PAT is never revoked. Enforced: `apps/server/src/engine/agent-executor.ts` (mint block, `revokePhaseToken` in `executeAgent` / `withAgentSession` / `executeCommand`), `apps/server/src/engine/github/git-auth.ts` `getInstallationToken`, `revokeInstallationToken`, `apps/server/src/engine/github/profiles.ts` `GITHUB_PERMISSION_PROFILES`.
  - I56 Every agent turn that reads text anyone can write (an issue, its thread, a reply, a PR's text or code) runs with a `read` token, and the harness posts its output: verify, qa-test, answer, explore (all four turns), issue-triage, issue-comment, pr-comment and demo. A turn's label/close/reopen decision is a fenced `issue-actions` block the harness applies to the run's own issue only (never to arguments the turn names), and explore's spec is posted by the harness (a comment on the run's issue, or a new issue in a managed repo). The remaining write-token turns either must write code (build, pr-fix, dependabot-ci-fix, dependabot-pr-merge, security-feedback) or read only the maintainer-merged default branch (security-review). Enforced: `apps/server/workflows/{explore,issue-triage,issue-comment,pr-comment,demo,answer}.ts` (`access: "read"`, `policy.gitAccess: "read"`); `apps/server/src/workflows/durable/lib/text-browser-synth.ts`; `apps/server/src/workflows/durable/lib/issue-actions.ts` `issueActionEffects` (`ISSUE_ACTIONS_EFFECT`, `PUBLISH_SPEC_EFFECT`); `apps/server/src/workflows/durable/lib/issue-label.ts` `issueLabelEffects`.
  - I58 Every formal review the bot's account submits, on any pull request, is checked when GitHub reports it (`pull_request_review.submitted`): one whose id is not in the harness's review record is logged as an error and dismissed where GitHub allows (a review on a commit another live run's open intent covers is read again, a bounded number of times, before it is judged). This covers a review submitted with any phase's token, including a copy used after the phase. Needs the App's "Pull request review" webhook subscription. Enforced: `apps/server/src/connectors/github-webhook.ts` `ownReviewOf` (`onOwnReview`, ahead of the bot-sender filter); `apps/server/src/workflows/handlers/own-review-check.ts` `checkOwnReview`; `apps/server/src/server.ts`.
- sinks: GitHub API writes under the bot identity.

### S12 Release and deploy pipelines
- paths: `.github/workflows/**`, `apps/server/deploy/aws/**`, `apps/server/Dockerfile`, `apps/server/docker-bake.hcl`, `apps/server/deploy/entrypoint.sh`
- reached by: P2 (pull requests to this repo), P8
- input: PR code run by CI, release tags, workflow_dispatch inputs.
- invariants:
  - I39 CI runs on `pull_request` (not `pull_request_target`) with `contents: read`. Enforced: `.github/workflows/ci.yml` `on`, `permissions`.
  - I40 npm publishing runs only on a release or manual dispatch, via OIDC trusted publishing with no npm token secret. Enforced: `.github/workflows/publish.yml` `npm` job, `.github/workflows/agentic-pi-npm.yml`.
- sinks: npm packages, GHCR images, Cloudflare deploys, the AWS deploy role.

### S13 CLI on the operator's machine
- paths: `packages/cli/src/**`
- reached by: P1/P7 (server responses), P8
- input: server URLs and API responses, OAuth redirects, local config.
- invariants:
  - I41 The stored CLI config (token) is written mode 0600 in a 0700 directory. Enforced: `packages/cli/src/cli-config.ts` `saveConfig`.
  - I42 Only http/https URLs are opened in a browser, as one argv entry without a shell. Enforced: `packages/cli/src/open-browser.ts` `browserCommand`, `openBrowser`.
  - I57 Every string the CLI prints that it did not write (API responses, stream events, OAuth redirects, `.lastlight/` files) loses escape sequences and C0/C1 controls except tab and newline before printing. Enforced: `packages/cli/src/terminal-safe.ts` `stripControl`, `sanitizeDeep`; `packages/cli/src/cli.ts` `handle`, `apiRequestStatus`; `packages/cli/src/cli-format.ts` `followSSE`.
- sinks: local file writes, process spawn, host `server` lifecycle commands.

## Global invariants
- G1 `lastlight-shared` and `lastlight-workflow-engine` never import `lastlight-core`, and the CLI never depends on core. Enforced: `scripts/lint-import-boundaries.mjs`.
- G2 Known credential values are replaced with `[REDACTED]` in logs, transcripts, telemetry and errors. Enforced: `apps/server/src/security/secret-redaction.ts` `registerSecret`, `registerSecretsFromEnv`.
