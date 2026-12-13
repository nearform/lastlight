# Phase 6: overlay TypeScript workflows

**Goal:** a deployment overlay can add a workflow, or adjust a built-in one, in TypeScript. This restores what overlay workflow YAML could do before the cut-over, and the TypeScript form composes with the built-ins instead of forking them.

**Why it is in the plan (decided 2026-12-13).** Adding a workflow from an overlay is a documented feature today: #368 gives an overlay-only workflow the right git access, and #164 lets it add a routable intent. Neither of our overlays uses it, but a third-party deployment may. The cut-over removes it (Phase 3 rejects `instance/workflows/*.yaml` at boot), so this phase is what makes that a temporary gap rather than a permanent removal. It supersedes the "follow-up issue" wording of decision 9.

**Changes prod behaviour?** Only for an overlay that ships `instance/workflows/*.ts`. None of ours do.

**Entry gate:** Phase 4 exit (every host on the durable engine). It may ship in the same release as Phase 5 or the one after; it does not wait for Phase 5's schema drop.

**Target:** the first release after the cut-over that can carry it. The gap during which an overlay cannot add a workflow should be one release, two at most.

**Exit gate:**
- an overlay can **add** a workflow (a new name), and it routes, is classifiable and gets its declared git access exactly as a built-in does;
- an overlay can **shadow** a built-in by name, composing it rather than copying it, and a core change to the built-in reaches the shadowing workflow;
- `lastlight repo config validate` typechecks `instance/workflows/` offline;
- an e2e scenario runs an overlay-added workflow and an overlay-shadowed built-in end to end;
- the Phase 3 boot error for `instance/workflows/*.yaml` names this replacement and links its docs.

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

- `apps/server/spec/` (workflows, configuration), the www overlay and configuration pages, `lastlight-overlay` plugin skill, and `apps/server/CLAUDE.md` "Configuration & deployment overlay".
- A `lastlight fork`-style scaffold for a shadowing workflow is a nice-to-have, not part of the exit gate.
