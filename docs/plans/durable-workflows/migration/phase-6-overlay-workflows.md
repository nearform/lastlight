# Phase 6: overlay TypeScript workflows

**Goal:** a deployment overlay can add a workflow, or adjust a built-in one, in TypeScript. This restores what overlay workflow YAML could do before the cut-over, and the TypeScript form composes with the built-ins instead of forking them.

**Why it is in the plan (decided 2026-12-13).** Adding a workflow from an overlay is a documented feature today: #368 gives an overlay-only workflow the right git access, and #164 lets it add a routable intent. Neither of our overlays uses it, but a third-party deployment may. The cut-over removes it (Phase 3 rejects `instance/workflows/*.yaml` at boot), so this phase is what makes that a temporary gap rather than a permanent removal. It supersedes the "follow-up issue" wording of decision 9.

**Changes prod behaviour?** Only for an overlay that ships `instance/workflows/*.ts`. None of ours do.

**Entry gate:** Phase 4 exit (every host on the durable engine) **and Phase 3 slice 4** (see "Before starting"). It may ship in the same release as Phase 5 or the one after; it does not wait for Phase 5's schema drop.

**Target:** the first release after the cut-over that can carry it. The gap during which an overlay cannot add a workflow should be one release, two at most.

**Exit gate:**
- an overlay can **add** a workflow (a new name), and it routes, is classifiable and gets its declared git access exactly as a built-in does;
- an overlay can **shadow** a built-in by name, composing it rather than copying it, and a core change to the built-in reaches the shadowing workflow;
- `lastlight repo config validate` typechecks `instance/workflows/` offline;
- an e2e scenario runs an overlay-added workflow and an overlay-shadowed built-in end to end;
- the Phase 3 boot error for `instance/workflows/*.yaml` names this replacement and links its docs.

## Before starting (checked 2026-12-16)

**Phase 3 is not finished, and its slice 4 must land first.** Both hosts are on the durable engine (Phase 4's real condition), but every routing fact an overlay workflow needs still comes from the YAML loader. The intent router, the classifier, chat's workflow list, triggers, the PR-scoped run lock, git access and workspace policy, the crons and the admin routes all read `apps/server/workflows/*.yaml`, not the ports. An overlay TypeScript workflow registered today would run if dispatched by name, but nothing would classify it, route an intent to it, lock its PR or give it the right token. The inventory and the rest of slice 4 (crons as data, the boot rejection, the evals `--engine yaml` path, the `fork` evals exception) are in [`phase-3-cut-over.md`](phase-3-cut-over.md) → "Where things stand (2026-12-16)". Do slice 4 as its own PR, then slice 5's docs, then this phase.

Doing this phase first would mean teaching each of those readers about a second, overlay source while they still read YAML, then rewriting them again in slice 4.

Already in place:

- **Phase 2's handoff holds.** Each port exports `definition`, `run(ctx, opts = ctx.options)`, its `options` zod schema and `configLayer` (e.g. `apps/server/src/workflows/durable/workflows/pr-review.ts`). The `lastlight-core/workflows` barrel does not exist yet; it is this phase's work.
- **The gap is documented.** Since v0.48.0 the `lastlight-overlay` skill (1.3.0) and `lastlight fork` say a server overlay cannot change or add a workflow yet, and point here.
- Not a prerequisite: Phase 5 (the schema drop) and the parked #552.

## Starting a session

Read in this order: this file, [`../04-overlays.md`](../04-overlays.md) (the design), [`00-engine-design.md`](00-engine-design.md) decisions 20 (options frozen at dispatch) and 21 (versions), then `apps/server/src/workflows/durable/workflows/index.ts` (the registry and `configLayer`), `durable/runtime.ts`, `durable/boot.ts`, `durable/retired-versions.ts` and `durable/graph-catalog.ts`. For evals: `apps/evals/CLAUDE.md` → "The two engines" and `apps/server/src/workflows/durable/evals.ts`. Work it like Phase 3: local slices on one branch, this file's Progress updated each slice, push and merge on the user's OK.

## Open questions for the user (settle before building)

1. **Graphs for overlay workflows.** The dashboard reads committed `workflow-graphs/<name>@<version>.json`, which core's CI extracts. An overlay workflow has none. Options: extract at boot (ts-morph in the server, slow and large), a CLI command that writes the graph into the overlay for commit (`lastlight workflow graph`), or the list view only. Leaning: the CLI command, and run it in the overlay's validate step.
2. **Shadowing and versions.** A shadowing workflow sets its own `version` (`acme-1`). When core changes the built-in it wraps, does the overlay's version have to change? The retired-version sweep fails runs of an unregistered version at boot, so an unchanged version over changed core code is a silent behaviour change for runs in flight.
3. **Typed options to expose first.** The design says start at zero. Is there a concrete first overlay (an operator's ask) to design against, or does the e2e fixture stand in?
4. **Imports.** Overlay code may import only `lastlight-workflow-engine/durable` and `lastlight-core/workflows`. Enforce at load (resolve hook) or by the CLI typecheck only?

## Evals (in scope)

An evals workspace is an overlay, so the eval harness must run its TypeScript workflows exactly as a server does:

- `runDurableWorkflow` (core's `durable/evals.ts`) accepts definitions loaded from the overlay through the same loader the server uses, so an added workflow and a shadowed built-in run in evals.
- `lastlight-evals run --overlay <dir>` loads `<dir>/workflows/*.ts`, and the scorecard stamps the overlay workflow's `version` so two arms over different versions are distinguishable.
- Once slice 4 deletes `--engine yaml`, this is how an evals-loop candidate changes a workflow's wiring (the `lastlight-evals-loop` skill's levers list still names `instance/workflows/pr-review.yaml`; replace it).
- A $0 test: an overlay fixture with one added and one shadowed workflow, run through `runDurableWorkflow` with the scripted model.

## Scope

The design is [`../04-overlays.md`](../04-overlays.md). In short:

1. **Loading.** The loader discovers `instance/workflows/*.ts` at boot and imports them. Node strips the types natively, so the host needs no build step. Overlay code may import only `lastlight-workflow-engine/durable` and a new `lastlight-core/workflows` barrel (built-ins and helpers).
2. **Compose, don't fork.** A same-name file shadows the built-in. It imports the built-in from the barrel, adds or wraps steps, and calls the built-in's `run` with typed options. Core changes keep flowing through.
3. **Typed options start at zero.** Only what a real overlay needs gets exposed. The first version is: load, add, shadow by name, plus whatever `options` the built-in already declares (decision 20).
4. **Trust boundary unchanged.** Only the operator overlay supplies workflow code. A repo's `.lastlight/` never does; the loader only scans the overlay directory.
5. **Validation is a typecheck.** The CLI ships the `.d.ts` for both barrels and runs `tsc --noEmit` over `instance/workflows/`. It still gains no runtime edge to core.
6. **Config stays config.** `models`, `variants`, `approval`, `disabled.*`, `routes`, `gate.*`, `fix.*` and `review.*` keep reaching workflows through `ctx.options`; the per-repo bounds are untouched.
7. **Versioning.** An overlay workflow's `version` is its own (e.g. `acme-1`). A run started on one version finishes on it, the same rule as built-ins (decision 21).

## What earlier phases must leave in place

So this phase is an addition, not a refactor:

- **Phase 2:** every port exports its `run` as a composable function plus its `definition`, from a module the `lastlight-core/workflows` barrel can re-export. A port that only registers itself, with no export, blocks shadowing.
- **Phase 3:** the boot error for `instance/workflows/*.yaml` says overlay TypeScript workflows are coming and where they will be documented. The breaking-change note says the same, with the target release.

## Docs

- `apps/server/spec/` (workflows, configuration), the www overlay and configuration pages, `lastlight-overlay` plugin skill (1.3.0 currently says workflows can't be changed from an overlay; rewrite it to teach authoring, or add a workflow-authoring skill), the `lastlight-evals-loop` levers list, and `apps/server/CLAUDE.md` "Configuration & deployment overlay".
- A `lastlight fork`-style scaffold for a shadowing workflow is a nice-to-have, not part of the exit gate.
