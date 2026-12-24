# Last Light CLI — `lastlight`

The published **`lastlight`** binary (`packages/cli`, bin → `dist/cli.js`). Two
distinct roles live here:

1. **A thin client** for a running instance — POSTs triggers and reads the admin
   API over HTTP. Target + token resolve from `--url`/`--token` →
   `LASTLIGHT_URL`/`LASTLIGHT_TOKEN` env → the current server in
   `~/.lastlight/config.json` → `http://localhost:8644`. The file remembers every
   server `login` signed in to (`{ current, servers: { <url>: { token, savedAt } } }`;
   an old single-server file reads as one, current); `use` switches. A token is
   only ever sent to the server that issued it: `--url <server>` brings that
   server's saved token, and an unknown URL gets none.
2. **Host-local server lifecycle** (`lastlight server …`) — runs *on the deploy
   host*, wrapping `docker compose`. Never goes over HTTP.

**Dependency invariant:** the CLI depends only on `lastlight-shared`,
`lastlight-workflow-engine` and `lastlight-code-facts` (`workspace:*`) — it
**never** gains an edge to `lastlight-core`. See the root `CLAUDE.md` dependency
graph.

## Files (`packages/cli/src/`)

```
cli.ts            Thin client that POSTs to a running server (the default entry).
cli-config.ts     Auth + target resolution helpers.
cli-server.ts     `lastlight server` lifecycle (docker compose wrappers). Single
                  source of truth for `server update` (pull/build/prune).
cli-format.ts     Table / age / color helpers for CLI output.
cli-timeline.ts   Session timeline renderer.
terminal-safe.ts  stripControl / sanitizeDeep — every string the CLI didn't write
                  (server, GitHub, Slack, Jira, MCP auth server, a repo's
                  `.lastlight/`) loses its escape sequences and C0/C1 controls
                  (but \n, \t) before it prints; chalk styles the cleaned text.
                  Applied once at `handle()` / `apiRequestStatus()` / `followSSE`,
                  and again where a module's data arrives (activity, mcp, repo,
                  the timeline's unwrapped results). New output of outside text
                  goes through it.
setup.ts          First-run setup wizard (client | server). Its provider picker
                  also offers "Self-hosted / gateway endpoint" (issue #373) —
                  point a provider at your own LLM gateway, or declare one the
                  registry has never heard of. That writes a `providers:` block
                  into the overlay config.yaml (routing, safe to commit) while
                  the key still goes to secrets/.env, and validates the URL with
                  the same shared function the server applies at boot.
fork-cli.ts       `lastlight fork` — copy a built-in workflow's TypeScript (and
                  assets) into the overlay. Everything is read as DATA, so no
                  code edge to core, and by default from the copy this package
                  SHIPS: `core-assets/` (below), so fork works offline in an
                  overlay repo with no checkout, at the CLI's own version.
                  `--home <core checkout>` reads a checkout instead (dev). The
                  source is core's snapshot `workflow-sources/<name>@<version>.ts`
                  at the version `workflow-sources/current.json` names (pinned
                  to the ports by core's workflow-sources test), and which
                  prompts and skills a workflow uses is `workflow-assets.json`
                  (each built-in's declared `assets`, pinned by core's
                  workflow-assets-manifest test). Also `--upstream-diff`.
workflow-graph-cli.ts  `lastlight workflow graph` — extract the overlay workflows'
                  graphs (`openworkflow-graph`, dynamically imported) into
                  `<overlay>/workflow-graphs/`, stamped with the boot loader's
                  source hash (`lastlight-shared/overlay-workflow-files`).
                  openworkflow-graph brings ts-morph (~14 MB, its own bundled
                  TypeScript); the import is dynamic so it stays off every
                  other command's startup path, like `lastlight facts`.
                  Helpers from `lastlight-core/workflows` resolve to core's
                  SOURCE in a checkout (`findCoreCheckout`: `--home`, cwd, its
                  parent, the server home); the bundle carries no core source
                  (public.ts's closure is ~100 files / 1.4 MB, state layer
                  included), so without a checkout a helper's own steps are
                  opaque. `server update` always has one (the server home).
pr-cli.ts         `lastlight pr retry` — the admin-API client for the PR retry surface.
mcp-cli.ts        `lastlight mcp list|login|logout` — the admin-API client for MCP OAuth sign-in,
                  plus the loopback listener `login` catches the browser's redirect on
                  (`listenForLoopbackRedirect`; RFC 8252, the only redirect Fling accepts).
repo-cli.ts       `lastlight repo` — a managed repo's own `.lastlight/` config layer
                  (fork prompts/skills into it, validate it offline, show the server's
                  effective view). Reuses fork-cli's copy + core-root helpers.
oauth-cli.ts      `lastlight oauth login|list|status|test|logout` (subscription logins).
jira-cli.ts       `lastlight jira webhook sync|status` — runs core's `lastlight-jira` in
                  the agent container (see "Jira webhook" below).
skills-install.ts `lastlight skills install` — install the Claude Code skills/plugin.
```

`lastlight facts` has no file here on purpose: it delegates to
`lastlight-code-facts` (which also installs its own `lastlight-facts` bin). The
`import()` in `cmdFacts` is **dynamic and must stay dynamic** — ts-morph is ~14 MB
of vendored compiler, and a static import would put it on `lastlight login`'s
startup path.

`packages/cli/tests/cli-server.test.ts` unit-tests the pure retention logic
(`tagsToPrune`) behind `server update`'s image prune.

## Client commands

```bash
lastlight login [url]                  # browser-handoff auth, save token (~/.lastlight)
lastlight login <url> --password       # headless fallback (POST /admin/api/login)
lastlight use [server]                 # switch: a URL, its host, or a unique part of the host (`use drizby`).
                                       # With none named: pick from a list on a terminal (several servers);
                                       # piped, --json or one server: list them (* = current)
lastlight logout [server]              # forget one server's token (default: the current one)
lastlight auth revoke-all              # POST /admin/api/auth/revoke-all: bump the server's session
                                       # epoch, signing EVERY session out (yours too). The other
                                       # `auth …` subcommands are still the `oauth` alias
lastlight status                       # instance URL, server health, token validity, auth mode
                                       # (on + methods | refuse — no login method set | disabled —
                                       # LASTLIGHT_AUTH_DISABLED; older servers: on/disabled)
lastlight chat [message]               # chat with the bot (REPL if no message; POST /api/chat)
# Triggers (POST /api/run, /api/build):
lastlight <github-url>                 # default: triage the issue (cheap)
lastlight owner/repo#N                 # shorthand
lastlight build owner/repo#N           # explicit full build cycle
lastlight triage|review owner/repo[#N] # repo-wide scan or single issue/PR
lastlight health|security owner/repo   # repo-level report
lastlight pr retry owner/repo#N [reason]  # un-stick a PR the bot escalated (re-arms BOTH
                                        # budgets + re-runs the stuck workflow; the hold
                                        # label / run lock / fork guard still win)
# Debug (read the admin API instead of SSH; all accept --json):
lastlight workflow list [--status s] [--workflow name] [--limit n]
lastlight workflow log <id> [--follow]
lastlight workflow retry <id>          # re-run a failed OR cancelled run from where it stopped
lastlight workflow graph [overlayDir]  # host-local: extract the overlay's workflows/*.ts graphs
                                       # into <overlay>/workflow-graphs/ (server update runs it)
lastlight session list|log <id> [--follow]
lastlight logs search "<text>" [--scope errors|messages|all]
lastlight server list                  # the lastlight-* docker containers
lastlight server logs [svc|container] [--tail n] [--since 10m] [--follow]
lastlight approvals list|approve <id>|reject <id> [--reason "..."]
lastlight cron list                    # scheduled jobs: schedule, next/last run, status
lastlight cron trigger <name>          # run a cron now (fire-and-forget; useful for testing)
lastlight cron enable|disable <name>   # toggle a cron on/off (idempotent)
lastlight stats [--daily n | --hourly n]
lastlight mcp list                     # the instance's MCP servers: kind, auth, sign-in state, token expiry
lastlight mcp login <server>           # sign the instance in to an OAuth MCP server: listens on 127.0.0.1
                                       # (ephemeral port), POSTs login { loopbackPort }, prints + opens the
                                       # authorization URL, catches the browser's GET /callback, posts that URL
                                       # to …/login/complete (only a callback with the URL's state). 5-min
                                       # timeout; listener closed on every path
lastlight mcp login <server> --paste   # browser on another machine: plain loopback redirect, paste the URL
lastlight mcp login <server> --public  # the instance's own public callback; polls GET /admin/api/mcp
lastlight mcp logout <server>          # forget the instance's tokens for that server
lastlight setup                        # first-run wizard (asks: client | server)
```

**Token lifetime.** A server token lasts 12 hours. `ensureFreshToken` (via
`token-refresh.ts`) renews the SAVED token of the targeted server once fewer than
`REFRESH_WHEN_UNDER_SECONDS` (6 h, half the lifetime) remain; the server refuses
past a 30-day session ceiling, after a password change, a lost org / Slack
membership or a revoke-all. A refused renewal of an expired token exits with a
`lastlight login <url>` hint; of a live one it warns and proceeds. A pasted
`--token` / `LASTLIGHT_TOKEN` is never renewed (12 h). `tests/token-refresh.test.ts`.

**No token in a URL.** `lastlight login`'s loopback listener receives
`?code=&state=` from the dashboard, never a token, and redeems the one-time code
at `POST /admin/api/auth/exchange { code, nonce: state }` (`login-handoff.ts`).
The listener (`listenForLoginCode`) binds `127.0.0.1` and takes only a callback
whose `state` matches (`sameState`, constant-time); a missing or wrong one is
answered 400 and ignored, up to `MAX_STRAY_CALLBACKS` (20). `mcp login`'s
listener (`listenForLoopbackRedirect`) does the same with the `state` from the
authorization URL (`expectState`), and refuses an authorization URL without one.
`setup` writes `instance/secrets/` 0700 and its files 0600 from creation
(`ensureSecretsDir`, `writeSecretFile`: O_NOFOLLOW, fchmod before writing).
`followSSE` (`cli-format.ts`) sends the token as an `Authorization` header; the
server no longer accepts `?token=`. `tests/login-handoff.test.ts`.

Per-command help: `lastlight <cmd> help` (e.g. `lastlight cron help`) — the
top-level `lastlight` / `--help` is a compact index; detail lives under each
command's help.

The seven trigger commands (`triage`, `review`, `health`, `security`, `verify`,
`qa-test`, `demo`) share one shape table near the top of `cli.ts`: `SKILL_MAP`,
`REPO_LEVEL_ONLY`, `TAKES_CLAIM` and `triggerUsage()` build both their
`HELP_TOPICS` entries and the validation `cmdSkill` enforces, so the usage a
user is shown is the usage that is checked. A target must parse as a GitHub ref
or match bare `owner/repo`; anything else (a typo, or the word `help`) dies
before the POST. It used to become a repo-wide scan target and dispatch a real
workflow — issue #361, covered by `tests/trigger-help.test.ts`.

## Un-stick a PR (`pr-cli.ts`)

`lastlight pr retry <owner/repo#N> [reason]` — the third of the three surfaces
that re-arm a pull request Last Light escalated (the other two are a
`@<bot> retry` comment and removing `requires-human`; see
[`docs/plans/stuck-pr-recovery/03-retry-intervention.md`](../../docs/plans/stuck-pr-recovery/03-retry-intervention.md)
and `apps/server/spec/05-router.md` → "Un-sticking an escalated PR"). One POST to
`POST /admin/api/prs/:owner/:repo/:number/retry`; everything after the reference
is the free-text reason, recorded on the retry and replayed to the next attempt
as a note (sanitized server-side — it can never forge a marker token).

The command is deliberately thin, because **every guard is the server's**: the
managed-repo allowlist, the hold label, the run lock, the fork guard and the fix
budgets are all decided at the same `applyPrDispatchGate` a webhook crosses. So
there are exactly three answers:

| server | meaning | CLI |
|---|---|---|
| 200 `dispatched: true` | re-armed and running now | ✓, naming the workflow, exit 0 |
| 200 `dispatched: false` | recorded — the gate skipped for an unrelated reason (a red base branch), so the next event honours it | ✓, naming the reason, exit 0 |
| 409 | refused, nothing recorded — the hold label, a run already working the PR, or a PR we could not read | the reason on stderr, **exit 1** |

That third row is why `pr retry` uses `apiPostStatus` rather than `apiPost`: a
refusal is an *answer*, not a transport failure, and `apiPost` dies on any
non-2xx. `parsePrRef` is narrower than `cli.ts`'s general `parseGitHubRef` on
purpose — a retry moves a PR's fix budgets, so an `/issues/N` URL is rejected
locally rather than 404'd remotely.

## Server lifecycle (HOST-LOCAL)

Run on the server, not over HTTP. These operate on a working directory (full repo
checkout + `instance/` overlay + `docker-compose.override.yml` symlink) resolved
from `--home` → `LASTLIGHT_HOME` → `~/.lastlight` `serverHome` → `~/lastlight`.

```bash
lastlight server setup                 # scaffold/adopt the working dir (clone core; clone OR
                                        # create the instance/ overlay — fresh overlay offers a
                                        # private `gh repo create`, via lastlight-shared's
                                        # overlay-bootstrap). Prompts, in order: GitHub tier →
                                        # App/PAT → domain → managed repos → STATE DATABASE
                                        # (SQLite default | external Postgres) → model+key →
                                        # admin password (default yes — with no login method the
                                        # server refuses every admin/API request; skipping needs a
                                        # second confirm and leaves a commented ADMIN_PASSWORD slot)
                                        # → Slack
lastlight server build                 # build the docker images FROM SOURCE (agent + sandbox-base
                                        # + sandbox + sandbox-qa) without starting anything — the
                                        # local-build escape hatch (server update pulls prebuilt)
lastlight server start|stop|restart [service]   # docker compose up -d / stop|down / restart
                                        # (start pre-checks the lastlight-agent image exists; if
                                        # not it points at `server update`)
lastlight server update                # the canonical deploy: stage+check the overlay, pull core, then PULL the
                                        # prebuilt images from GHCR (ghcr.io/nearform/lastlight-*)
                                        # tagged by deploy.version (else :latest) + re-tag to the
                                        # local names, up -d --remove-orphans, recreate sidecars,
                                        # health-check, then prune superseded image versions
                                        # (keeps the newest two per repo, or deploy.keepImageVersions). --local builds from
                                        # source instead. The overlay's new commit is checked in the
                                        # new agent image (workflows + every DB-free boot refusal)
                                        # BEFORE instance/ moves, the image is re-tagged or anything
                                        # restarts. [--no-core --no-overlay --no-build
                                        # --no-prune --local --yes --skip-workflow-check]
lastlight server status                # compose ps + core/overlay version drift +
                                        # forked-asset overrides (shadows default / added)
lastlight server db check              # can the agent reach its state database? [--url <url>]
lastlight server db migrate            # copy the SQLite state into Postgres — one way, verified
                                        # [--to <postgres url>; default: the container's own
                                        #  DATABASE_URL, so no credential on the command line]
                                        # [--from <path> --driver pg|neon --batch n
                                        #  --dry-run --truncate --yes]
```

`server db` does **not** run on the host (nor does `lastlight jira webhook`,
below): both `db` commands shell out to `docker compose run --rm --no-deps
--entrypoint node agent /app/dist/state/state-cli.js …`, so the work happens
inside the agent image.
That is forced rather than chosen — `pg`, `@libsql/client` and the two Drizzle
schemas live in `lastlight-core`, and the CLI may never gain an edge to it — but
it is also the right answer: the probe then runs from the network the harness
will actually run on. `--no-deps` matters (compose would otherwise start the
egress sidecars as a side effect of a data migration), and so does
`--entrypoint node` (the image's normal entrypoint boots the harness, which
would open the database the command is about to copy). `migrate` refuses to run
while the agent is up, because a concurrent writer produces a target that is
quietly short of rows. Contract + the value-mapping details:
`apps/server/spec/10-state.md` → "Moving an existing database to Postgres".

**`server setup` refuses to nest the working directory inside another git
repository** (`guardNestedHome`). The prompt resolves its answer against the
current directory, so running setup from inside the lastlight checkout and
answering `lastlight` cloned the whole core repo to `packages/cli/lastlight` —
~50 MB of nested repo that the outer repo then staged on the next `git add -A`,
with setup reporting success throughout. Nesting inside the **core** checkout is
a hard refusal; any other enclosing repo asks for confirmation (defaulting to
no), because a home directory that is itself a dotfiles repo makes `~/lastlight`
"nested" while being exactly right. `--yes` refuses either way — CI has nobody
to ask.

`server update` (`cli-server.ts`) is the single source of truth for a deploy:
fetch and stage the `instance/` overlay's new commit first (so a freshly-bumped
`deploy.version` core pin is visible; the live checkout moves only after the
check below), converge the core checkout to that pin (`readCorePin`, else `main`),
**pull** the prebuilt GHCR images (`--local` builds from source in dependency
waves: `sandbox-base` before `sandbox`/`sandbox-qa`), check the overlay's
TypeScript workflows (below), `up -d --remove-orphans`,
force-recreate the egress sidecars and check each is on its static IP on
each sandbox network (`sandbox-strict`, `sandbox-open`; a drifted one fails the
command), remove the pre-split `sandbox-egress` network once nothing uses it (it
refuses up front while a sandbox is still attached to it), health-check `:8644/health`, then prune
superseded image versions (keeps the newest `KEEP_IMAGE_VERSIONS` = 2 per repo,
or the overlay's `deploy.keepImageVersions`; a pinned deploy also drops a stale
`:latest`).
**The overlay check (#435 Phase 6; deploy safety).** `instance/` is
bind-mounted into the running agent, so `server update` never pulls into it
blind: it `git fetch`es the overlay, extracts the upstream commit (`git
archive` + `tar`) into a temp tree (`stageOverlay`), and reads that tree's
`deploy.version` for the core pin and image tag. Then, for EVERY overlay
(workflows or not), before anything live changes: `docker run --rm
--entrypoint lastlight-workflows -v <candidate>:/overlay:ro [-v
instance/secrets:/overlay/secrets:ro] [-v <records>:/previous-hashes.json:ro]
<image> check /overlay [--previous-hashes /previous-hashes.json]`, where
`<image>` is the pulled `ghcr.io/nearform/lastlight-agent:<tag>` not yet
re-tagged, or with `--local` `lastlight-agent:candidate` (`docker build`,
`buildCandidateAgentArgv`; the sandbox images are built only after the check),
or with `--no-build` the local `lastlight-agent`. The check is core's bin (core's
dependencies, which the CLI may never import): the workflows' typecheck and
loader checks plus every DB-free boot refusal (core's `runBootChecks`: config
incl. `routes:`, the catalog, triggers, option blocks). `<records>` is the
running server's `overlay-workflow-sources`, read by `docker compose exec -T
--user lastlight agent lastlight-workflows hashes` (no running agent or an
older image: skipped, boot enforces the version rule). The graphs are extracted
into the candidate. Only after a pass: `git merge --ff-only <sha>` in
`instance/` (`promoteOverlay`), the graphs copied into
`instance/workflow-graphs/`, the image re-tagged `lastlight-agent`, then
restart. A failed check exits 1 having changed nothing (live overlay, image
tags, sandbox images); an image without the bin is a warning.
The overlay's PR CI (`validate.yml`) runs the same check with `--no-secrets` (no `secrets/` there: a config-required secret such as `JIRA_*` is not demanded, every structural check still runs); `server update` always runs the full check with the live secrets. `--skip-workflow-check` skips the check and graphs. `--no-overlay` checks the
live `instance/` in place. `tests/server-update-workflows.test.ts` pins the
order with git/docker/tar mocked.

**Sandbox profiles (issue #179, `sandbox-profiles-cli.ts`).** Once the stock
sandbox image is in place (after the deferred sandbox pull, or the `--local`
sandbox build; also at the end of `server build`), `ensureSandboxProfiles`
reads the overlay's `sandbox.profiles` with shared's `readOverlaySandboxProfiles`
(the boot's own validator, so a block the server would refuse fails here) and
builds each `tools`/`apt` profile in two stages (install, then bake the tools'
env as `ENV`) unless the image's `dev.lastlight.profile-hash` label already
matches, pulls each `image` profile, and runs the contract script against every
one. A failure is reported but does not abort the deploy (on the pull path the
agent is already serving): `server update` health-checks, then exits 1 naming
the profile. Docker is reached through the injected `ProfileDocker`, so
`tests/sandbox-profiles-cli.test.ts` scripts its replies.

The CLI is the **control plane** — npm-versioned and separate from the agent image
it builds, so it survives the agent container recreating itself. For the full
release→deploy flow see [`docs/RELEASING.md`](../../docs/RELEASING.md) and
`apps/server/CLAUDE.md` → Deployment.

The AWS reference deployment
([`apps/server/deploy/aws/`](../../apps/server/deploy/aws/CLAUDE.md)) ships an
overlay template, `overlay/ci-deploy.sh`, that drives this command over SSM:
`server update --yes` (full) and `server update --no-core --no-build --yes` +
`server restart agent` (fast). Renaming or changing those flags breaks every
deployment built from it, so update the template with them.

## Jira webhook (`jira-cli.ts`, #501)

```bash
lastlight jira webhook status          # report drift against config (no writes); exit 3 on drift
lastlight jira webhook sync [--yes]    # show the plan, ask, then create / update / de-duplicate
                                       # the admin webhook; always sets its secret
lastlight jira automation              # print the Jira Automation flows a project admin sets up
                                       # instead of the webhook (#501 phase 6); no writes
```

`automation` runs the same way (`jiraAutomationArgv`) but forwards no admin
credential: the core bin calls only `myself` (the runtime token) to fill the
bot's account id into the flows (`engine/jira/automation-flows.ts`).

Like `server db`, the work runs inside the agent image (`lastlight-jira`, in core)
via `docker compose run --rm --no-deps --entrypoint node agent …`, because the
Jira client and config loader live in core. Webhook management needs a Jira-admin
credential the deployment never stores: the operator sets `JIRA_ADMIN_EMAIL` /
`JIRA_ADMIN_TOKEN` in their shell (the help shows a `read -rs` prompt so the token
stays out of history) and the CLI forwards them **by name** (`-e NAME`), so the
value never appears in the args. `sudo -u lastlight -i` clears the environment,
so set them inside that shell. `jiraWebhookArgv` is pure and unit-tested.

`sync` asks "Apply these changes? [y/N]" in the container; the prompt works because
`runStepExit` inherits stdio and `compose run` (no `-T`) gives the container a
terminal. `--yes` is the global boolean flag, forwarded as an argument; with no
terminal and no `--yes` the bin refuses (exit 2). A decline exits 0. `sync` always
sets the secret (Jira can't show it to compare), and `status` never counts that
as drift.

## Fork built-ins (`fork-cli.ts`)

Copies the chosen built-ins into `instance/`: a workflow's TypeScript replaces
the built-in by name; prompts, skills and agent-context shadow the defaults by
logical name. Destination: explicit `--home` → `<home>/instance`; else cwd if
it's an overlay (`config.yaml` or `secrets/`, and not a core checkout — one
with `workflow-assets.json`, because an overlay that forked a workflow with its
assets has `workflows/` + `skills/` too); else `<checkout>/instance` in a
checkout; else a workspace's `instance/`; else the server home's.

**The built-ins are bundled** (#435 Phase 6, user decision 2026-12-16).
`scripts/copy-core-assets.mjs` copies, as data, from `apps/server/` into
`packages/cli/core-assets/` (gitignored, in `files`): `workflow-assets.json`,
`workflow-sources/**` (every version, for `--upstream-diff`),
`workflows/prompts/**`, `skills/**`, `agent-context/**` — ~545 KB unpacked,
~200 KB of tarball. It runs on `prebuild` and `prepack` (missing source = hard
failure, so no tarball ships without it) and on `prepare` with `--if-present`
(the docker install stage has no `apps/server/`; the three Dockerfiles' CLI
build stages COPY those paths in before `pnpm --filter lastlight build`).
`turbo.json` lists them as `lastlight#build` / `lastlight#test` inputs and
`core-assets/**` as a build output, so a prompt edit re-stages. `fork` and
`repo fork` read it through `builtInCoreRoot(home)` — `--home` wins (and must
be a checkout; never a silent fallback). `tests/core-assets-bundle.test.ts`
pins the copy byte-for-byte to `apps/server/` (fails until you rebuild after
editing a prompt) and forks from it with no checkout anywhere.

```bash
lastlight fork                         # list forkable workflows + agent-context (marks forked)
lastlight fork <workflow>              # its TypeScript → instance/workflows/<workflow>.ts: core's
                                        # workflow-sources/<wf>@<v>.ts with only version → "<v>-fork.1"
                                        # and forkedFrom: { workflow, version } added. Refuses if the
                                        # file exists (--force overwrites).
lastlight fork <workflow> --with-assets   # … plus every prompt + skill it declares (workflow-assets.json)
lastlight fork <workflow> --upstream-diff # in the overlay: unified diff of workflow-sources/<wf>@<forkedFrom.version>.ts
                                        # → the current version's snapshot, or "up to date"
lastlight fork all                     # every prompt + skill + agent-context + classifier (no workflow code)
lastlight fork agent-context [file]    # all agent-context/*.md (soul/rules/security), or one file
lastlight fork sandbox [name]          # scaffold a sandbox profile image (issue #179):
                                        # sandbox/<name>/Dockerfile FROM ghcr.io/nearform/lastlight-sandbox
                                        # at deploy.version + .github/workflows/sandbox-image-<name>.yml
                                        # (builds + pushes it to the overlay's GHCR) [--force]
lastlight fork classifier              # the base intent-classifier prompts (classifier.md +
                                        # classify-adds-info.md) [--home <core checkout>] [--force]
```

## Per-repo config layer (`repo-cli.ts`, issue #180)

A **managed repo** may commit a `.lastlight/` directory that overrides a bounded
subset of config for runs against itself — same on-disk shape as an instance
overlay (`lastlight.yml`, `workflows/prompts/*.md`, `skills/<name>/SKILL.md`,
`agent-context/*.md`). These commands are that layer's authoring side and run
**inside your own code repo**, writing `<git repo root>/.lastlight/`.

```bash
lastlight repo fork                    # list what a repo may override
lastlight repo fork all                # every workflow's prompts + skills + agent-context + classifier
lastlight repo fork <workflow>         # a workflow's PROMPTS + SKILLS — never its code
lastlight repo fork agent-context [f]  # agent-context/*.md (ADDITIVE only — rename before committing)
lastlight repo fork classifier         # the base intent-classifier prompts [--home dir] [--force]
lastlight repo config validate         # check ./.lastlight/ offline; non-zero exit if anything is rejected [--json]
lastlight repo config show <owner/repo>  # the server's effective post-bounds config + provenance
                                        # (GET /admin/api/repos/:owner/:repo/config) [--refresh] [--json]
```

Three rules the commands enforce and explain in their output:

- **No workflow code.** A repo may retune a workflow's prompts and skills, never
  its definition (steps, permission profiles, approval gates) — `repo fork
  <workflow>` copies the prompts + skills only. Only the deployment overlay may
  replace a workflow (`lastlight fork <workflow>`).
- **agent-context is additive.** A repo file whose basename matches a built-in
  (`soul.md`, `rules.md`, …) is ignored at runtime, so `repo fork agent-context`
  warns to rename what it just copied.
- **No guessed destination.** Unlike `fork`, this never falls back to the server
  home's `instance/` — it refuses outside a git repo. (The built-ins are the
  CLI's bundled copy, as for `fork`; `--home` points at a core checkout to read
  them from instead.)
- **No writing through links.** `.lastlight/` is committed content, so every
  repo-fork write lstat-checks each component from `.lastlight` down
  (`CopyConfine` on `copyFile`/`copyDir`) and refuses a symlink, a non-regular
  destination, or (with `--force`) a symlink inside an existing skill directory.

`validate` runs the SAME pure validators the server runs
(`lastlight-shared/repo-config-schema` — the schema, operator bounds and merger
were factored out of `lastlight-core`'s `src/config/repo-config.ts` precisely so
the CLI can validate offline without an edge to core). It checks against the
*shipped default* bounds — `DEFAULT_REPO_CONFIG_ALLOW_KEYS` = `models`,
`variants`, `crons`, `disabled.workflows`, `disabled.crons`, `approval`,
`autonomy.gates`, `fix`, `dependencies`, `review`, `notifications`, `services`,
`gate`, `sandbox` — since it can't know a deployment's narrowing; `repo
config show` is the authoritative
per-server answer. It errors if there's no `.lastlight/` directory at all, and
prints three blocks: the accepted files grouped by role (config / prompt / skill
/ agent-context), the **effective config overrides** it would apply, and every
rejection with its warning code. A `crons:` block is deliberately absent from the
overrides block — it's read off the raw layer by the scheduler at tick time, not
merged into the per-run config — and the "no config overrides" line says so.

Offline validation of the three **policy blocks** (`fix` / `dependencies` /
`review`, issues #251/#252) is deliberately the *widest* answer, not a guess:
merging against an empty base clamps them against the shipped values, which is
the loosest any deployment can be. So a value `validate` accepts may still be
clamped by a stricter operator — `repo config show` is where you find out. The
new warning code is **`policy-downgrade`** (`WARNING_LABEL` → "policy
downgrade"): the repo tried to be *less* conservative than the operator, so the
leaf was dropped and the operator's value stands. `repo config show` grew the
matching **Fix policy** / **Dependencies policy** / **Review policy** sections,
each with the same per-leaf provenance as Models / Approval gates.

`--dir <repo>` overrides the git-root discovery for `repo fork` / `repo config
validate` (mostly for tests); it still refuses a directory with no `.git`.

## Install the Claude Code skills (`skills-install.ts`)

Prefers `claude plugin marketplace add nearform/lastlight` (remote GitHub → skills
auto-update; `--local` uses the bundled `plugins/` path); falls back to copying
skill dirs into the scope's `.claude/skills`.

```bash
lastlight skills install               # → ~/.claude/skills (user) [--scope project] [--local] [--no-marketplace]
lastlight skills list                  # bundled skills + where they're installed
lastlight skills uninstall             # remove them [--scope user|project]
```

## Subscription logins (`oauth-cli.ts`)

Browser OAuth flow + credential store at `$STATE_DIR/auth.json` (override
`LASTLIGHT_AUTH_FILE`); restart the agent to apply. Codex is chat-only (no sandbox
env-token route).

```bash
lastlight oauth login [provider]       # openai-codex | anthropic | github-copilot
lastlight oauth list                   # providers + login status
lastlight oauth status                 # store path + token expiry
lastlight oauth test <provider>        # force a refresh to verify the login
lastlight oauth logout [provider]      # remove one (or all) [--auth-file f] [--state-dir d]
```

## Deterministic PR analysis (`lastlight facts`)

Delegates to [`packages/code-facts`](../code-facts/CLAUDE.md) — changed symbols
and their impact cone, contract deltas, the constants-minus-literals
subtraction, dependency deltas, scanner patterns and changed-line coverage.

```bash
lastlight facts all --repo . --base main --head HEAD --out facts.json
lastlight facts constants --repo . --base main         # one extractor
lastlight facts toolchain                              # pins vs what resolved
lastlight-facts …                                      # the same code, own bin
```

Exit codes are the contract: `0` trustworthy, `2` could not run, `3` degraded
(the document's `degraded[]` says why). `--never-fail` writes a
`coverage: "none"` envelope and returns 0 instead — that is the flag a **workflow
phase** uses, because a failed run records no assessed SHA and gets re-dispatched
every thirty minutes, forever.

**Why the CLI carries it at all:** the eval harness runs `--sandbox none`, on the
host, so an image-only toolchain would be unmeasurable. That is also why it is a
published package — the CLI's `workspace:*` edge becomes a concrete version at
pack time. It adds ~22 MB to a global install.

## Commands (dev)

```bash
pnpm --filter lastlight build          # tsc → dist/ (+ chmod cli.js)
pnpm --filter lastlight typecheck
pnpm --filter lastlight test           # vitest
pnpm --filter lastlight exec tsx src/cli.ts <args>   # run from source (the `cli` script)
```
