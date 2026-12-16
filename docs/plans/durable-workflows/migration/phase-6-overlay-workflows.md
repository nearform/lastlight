# Phase 6: overlay TypeScript workflows

**Goal:** a deployment overlay can **add** a workflow and **fully replace** a built-in one, in TypeScript. This restores what overlay workflow YAML could do before the cut-over, and goes further: a replaced workflow owns its steps, prompts, policy and triggers.

**Why it is in the plan (decided 2026-12-13).** Adding a workflow from an overlay was a documented feature (#368 gives an overlay-only workflow the right git access, #164 lets it add a routable intent). Phase 3 removed it: `instance/workflows/*.yaml` now refuses boot. This phase makes that a short gap, not a permanent removal. The user called it critical (2026-12-16).

**Changes prod behaviour?** Slices 1 and 2 change none (zero e2e history diffs is their bar). Slices 3–6 only for an overlay that ships `instance/workflows/*.ts`, except that `routes:` config is retired (slice 2).

**Entry gate:** met. Phase 3 is merged (#578, `df9feb75`, 2026-12-16): every routing fact comes from the durable definitions through the workflow catalog (`src/workflows/catalog.ts`), crons are data (`crons/`), and the YAML dialect is gone. Phase 5 is not a prerequisite.

**Exit gate:**
- an overlay can **add** a workflow (a new name) that routes by intent, reacts to GitHub events through `on:`, is classifiable, gets its declared git access and its own config block, exactly as a built-in does;
- an overlay can **fork** a built-in (`lastlight fork <wf>`), change anything in it including its triggers, and the fork replaces the built-in by name;
- the server image's typecheck validates `instance/workflows/` in the overlay's PR CI and in `server update`, and the deploy stops before restart if it fails;
- graphs for overlay workflows are generated automatically on deploy;
- evals run forked and added workflows through the same loader;
- e2e: an added workflow triggered by `on: pr.opened`, a fork of pr-review with an extra step, a fork that changes its triggers;
- the Phase 3 boot error for `instance/workflows/*.yaml` names this replacement and links its docs.

## Decisions (grilled with the user, 2026-12-16)

These replace the earlier "compose, don't fork" design in [`../04-overlays.md`](../04-overlays.md) and the four open questions this file used to carry.

1. **Fork at the workflow level, never the step level.** An overlay file with a built-in's name **replaces** it entirely; there is no wrapping or step-level composition API. `lastlight fork <wf>` copies the built-in's TypeScript into the overlay as the starting point. A fork keeps referencing the default prompts and skills by path unless the operator forks those too. From then on the copy is the operator's: core fixes do not flow into it.
2. **Built-ins import only from public modules.** The built-in ports themselves import only `lastlight-workflow-engine/durable`, a new `lastlight-core/workflows` module (the helpers real workflows use: config lookups, phase notes, the fix loop, fan-out, review-triage, …), `zod` and `node:*`. A core test fails CI on any other import from a port. So a fork is a byte-identical copy that compiles on day one, and a helper signature change breaks the built-ins in core's CI first.
3. **Versions.** `lastlight fork` writes `version: "<builtin>-fork.1"` (e.g. `1-fork.1`) and `forkedFrom: { workflow, version }`. Deploying a fork means runs parked under the replaced built-in's version get the standard unregistered-version treatment (fail with the re-run link); no draining. Editing a fork requires a version bump: boot refuses an overlay workflow whose source hash changed while its version did not (hash recorded at the last boot).
4. **Staying current: an upstream diff, no warning.** Core ships `workflow-sources/<name>@<version>.ts` snapshots beside `workflow-graphs/`, written by CI. `lastlight fork <wf> --upstream-diff` shows the diff between the fork's `forkedFrom.version` and the current built-in. No boot warning and no dashboard badge (the user's call). A three-way `--rebase` is a possible follow-up, not Phase 6.
5. **`on:` triggers, with named guards.** A definition gains `on:`, a typed list of matchers: `{ event: "pr.opened" }`, `{ event: "issue.labeled", label: "needs-security" }`, `{ event: "pr.labeled", guard: "reviewRequestLabel" }`, `{ command: "review" }`. Guards are named, typed policy functions exported from `lastlight-core/workflows`: today's router policies (the question classifier on `issue.opened`, the autonomy stage on `issue.labeled`, the review trigger and request label, dependency PR, requested-from-bot, …).
6. **Built-ins move onto `on:` too, and the router shrinks.** The router becomes: normalise the event, run the global gates (hold labels, managed repos, bot-loop safety), find the workflows whose matchers fit, run their guards, dispatch. `routes:` config is retired with a boot error pointing at forking. If several workflows match one event, **all of them run** (independent runs; the PR lock serialises PR-scoped ones).
7. **Graphs are generated on deploy.** `lastlight server update` (the host CLI is pinned to `deploy.version`) typechecks, then extracts graphs for `instance/workflows/*.ts` into a gitignored `instance/workflow-graphs/` with a source hash, before restarting. A failed typecheck stops the deploy; the old version keeps running. The overlay scaffold (`lastlight overlay init` / the `lastlight-overlay` skill) writes a `.github/workflows/validate.yml` that runs the same check on every PR, at the overlay's pinned version; our two overlays get it by hand. The dashboard falls back to the step-list view when a graph is missing or its hash is stale. Graph extraction stays in the CLI (ts-morph is already there through `lastlight-code-facts`).
8. **Imports: anything Last Light has installed.** No allow-list, no supported/unsupported tiers (the user's call). An overlay workflow's bare imports resolve against core's own installed packages; relative imports within `instance/workflows/` work. No npm install step. The guarantee is the typecheck, which runs **inside the release's server image** (`docker run ghcr.io/nearform/lastlight-agent:<version> lastlight-workflows check /overlay`), because the CLI cannot depend on core and so cannot see core's dependencies. Release notes call out changes to `lastlight-core/workflows` as a courtesy, not a contract.
9. **Assets are declared on the definition.** `defineWorkflow({ assets: { prompts: [...], skills: [...] } })`, built-ins included; `BUILT_IN_WORKFLOW_ASSETS` (`packages/shared/src/workflow-assets.ts`) goes. Boot validates every registered workflow's assets against the asset layers and `disabled.*` (today `validateWorkflowAssets` skips non-built-ins). The kernel refuses, at the step, a prompt render or skill load not in `assets`, so a declaration cannot silently go stale. `lastlight fork` reads it to list what a fork uses, and `--with-assets` copies them too. Core's manifest test keeps pinning built-in declarations to code.
10. **Evals use the same loader.** `runDurableWorkflow` loads `<workspace>/workflows/*.ts` exactly as the server does. Scorecards stamp each workflow's `version` and source hash. The `lastlight-evals-loop` skill's levers list gains "fork the workflow", under the same train/held-out discipline. A $0 test runs one fork and one added workflow with the scripted model.
11. **Per-workflow config.** A generic `workflows.<name>:` block in `config.yaml`, validated at boot against that workflow's `options` zod schema (a typo fails boot naming the key), applied over `configLayer`'s output and frozen at dispatch. Works for forks' added options too. A repo's `.lastlight/` cannot set `workflows.*` in Phase 6 (a later `options` annotation could mark repo-safe options). `models.<name>`, `variants`, `approval` and `disabled.workflows` apply by name as today.
12. **Trust boundary unchanged.** Only the operator overlay supplies workflow code; a repo's `.lastlight/` never does, and the loader scans only the overlay directory.

## Slices

Stacked locally like Phase 3, this file's Progress updated each slice, push and merge only on the user's OK.

1. **The public module.** `lastlight-core/workflows`; every built-in imports only through it (plus the engine, `zod`, `node:*`), with the CI test. `assets` and `forkedFrom` on the definition; the asset manifest goes. No behaviour change.
2. **`on:` and guards.** Built-ins declare `on:`; the router shrinks to gates + matching + guards; `routes:` retired with a boot error. Bar: zero e2e history diffs, the router tests rewritten against matchers.
3. **The overlay loader.** `instance/workflows/*.ts` loaded at boot (Node type stripping, imports resolved against core), same-name replaces; the version rules (forced bump via source hash); assets validated for every workflow; the `workflows.<name>` config block; the overlay-YAML boot error points at the new docs.
4. **Tooling.** `lastlight fork <wf>` copies the TS (`--with-assets`); `workflow-sources/` snapshots + `--upstream-diff`; `lastlight-workflows check` in the image; graph extraction in the CLI; both run by `server update`; the scaffolded `validate.yml`.
5. **Evals.** The shared loader in `runDurableWorkflow`, scorecard stamps, the evals-loop skill's levers.
6. **e2e and docs.** The three scenarios in the exit gate; spec (workflows, configuration, router), the www overlay pages plus a workflow-authoring page, the `lastlight-overlay` skill rewritten to teach forking and authoring, `apps/server/CLAUDE.md` "Configuration & deployment overlay".

**Release:** slices 1 and 2 change no behaviour and may ship in any release as they merge (keeping the router change small and separate). Slices 3–6 ship together as one feature release: a loader without the tooling is a trap.

## Starting a session

Read in this order: this file, [`00-engine-design.md`](00-engine-design.md) decisions 20 (options frozen at dispatch) and 21 (versions), then `apps/server/src/workflows/durable/workflows/index.ts` (the registry and `configLayer`), `src/workflows/catalog.ts` and `catalog-validate.ts`, `engine/router.ts` (for slice 2), `durable/runtime.ts`, `durable/boot.ts`, `durable/retired-versions.ts` and `durable/graph-catalog.ts`. For evals: `apps/evals/CLAUDE.md` and `apps/server/src/workflows/durable/evals.ts`. [`../04-overlays.md`](../04-overlays.md) is the earlier compose-based design, superseded by the decisions above.

## Progress

- **Design grilled and decided (2026-12-16).** The twelve decisions above. Nothing built yet; slice 1 is next.
