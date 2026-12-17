# Forking built-ins with `lastlight fork`

`lastlight fork` copies a built-in into the overlay (`instance/`) so your copy
replaces or shadows the default. It's host-local: it reads and writes files in
the working directory, not over HTTP.

**It needs no core checkout.** The `lastlight` CLI ships the built-ins it
forks from (`core-assets/` in the package), copied from core at the CLI's own
version: the workflow source snapshots, every version of them
(`apps/server/workflow-sources/`), the asset manifest
(`apps/server/workflow-assets.json`), the prompts, skills and persona files. So
fork works offline in an overlay repo on a laptop, and what it copies matches
the CLI's version: keep the CLI at the release you deploy (`npm i -g
lastlight@<deploy.version>`). It never imports core; the copies are data.
`--home <core checkout>` reads a local checkout's built-ins instead (core
development).

Destination (where the fork is written) resolution:
- an explicit `--home <checkout>` → `<checkout>/instance`;
- standing inside an overlay (`instance/` itself) → writes there;
- standing in a core checkout → `<checkout>/instance`;
- standing in a workspace that *contains* an overlay (e.g. an **evals
  workspace**: `instance/` + `evals/`) → that `instance/`;
- otherwise → `LASTLIGHT_HOME` / the saved server home / `~/lastlight`.

## Commands

```bash
lastlight fork                         # list forkable workflows + agent-context + classifier; marks what's already forked
lastlight fork <workflow>              # the workflow's TypeScript → instance/workflows/<workflow>.ts
lastlight fork <workflow> --with-assets   # … plus every prompt and skill it declares
lastlight fork <workflow> --upstream-diff # what changed in the built-in since you forked it
lastlight fork all                     # every prompt + skill + agent-context file + the classifier (no workflow code)
lastlight fork agent-context [file]    # soul.md / rules.md / security.md, or one of them
lastlight fork classifier              # the base intent-classifier prompts
```

Flags: `--force` overwrites an existing overlay copy (otherwise an existing
prompt or skill is skipped, and an existing workflow fork is refused);
`--home <core checkout>` forks from that checkout's built-ins into its `instance/`.

## What each fork copies

- **`lastlight fork <workflow>`** writes `instance/workflows/<workflow>.ts`: the
  built-in's TypeScript, byte for byte, except that `version: "1"` becomes
  `version: "1-fork.1"` and `forkedFrom: { workflow, version }` is added. That
  file **replaces the built-in** of the same name on the next boot: its steps,
  its triggers (`on:`), its policy, everything. The built-ins import only public
  modules (`lastlight-core/workflows`, `lastlight-workflow-engine/durable`,
  `zod`, `node:*`), so the copy compiles as it is. Its prompts and skills still
  come from core unless you also pass `--with-assets` (or fork them later). If
  the file already exists the command refuses, saying so; `--force` overwrites
  it and your edits are lost.
- **`--with-assets`** also copies every prompt (`workflows/prompts/*.md`) and
  skill (`skills/<name>/`) the workflow declares in its `assets`.
- **`lastlight fork all`** copies every workflow's prompts and skills, all
  agent-context files and the classifier prompts. It copies no workflow code:
  replacing a workflow is one decision per workflow.
- **`lastlight fork agent-context [file]`** copies the persona files
  (`agent-context/*.md`) into `instance/agent-context/`.
- **`lastlight fork classifier`** copies the base intent-classifier prompts
  (`workflows/prompts/classifier.md` and `classify-adds-info.md`). Each
  workflow's own category text is its definition's `classification`, which a
  workflow fork carries.

`agent-context` and `classifier` are forked only via their literal targets: a
bare name is always treated as a workflow.

## Editing a forked workflow

1. `lastlight fork <workflow>` (from inside the overlay).
2. Edit `instance/workflows/<workflow>.ts`. **Bump its `version` on every
   change** (`1-fork.1` → `1-fork.2`): the server records each overlay
   workflow's source hash and refuses to boot when the file changed but the
   version did not. A helper module goes in a subdirectory
   (`workflows/lib/x.ts`) and is imported relatively (`./lib/x.js`).
3. A prompt or skill the workflow uses must be listed in its
   `assets: { prompts, skills }`; an undeclared one fails the step.
4. Commit and push the overlay. Its `.github/workflows/validate.yml` (written by
   the scaffold) typechecks the workflows on every pull request, in the agent
   image of the release the overlay pins (`deploy.version`).
5. Deploy with `lastlight server update`: before restarting anything it runs
   the same check (`lastlight-workflows check`) inside the new release's image,
   and stops the deploy with `file:line` errors if it fails (the running
   version stays up). It then extracts each workflow's graph into the
   gitignored `instance/workflow-graphs/` for the dashboard, reading core's
   helper sources from the server's checkout. (`lastlight workflow graph` run
   by hand needs a core checkout too, found beside the overlay or named with
   `--home`; without one the helpers' own steps are drawn as opaque nodes.)

To check by hand, in the overlay: `docker run --rm --entrypoint
lastlight-workflows -v "$PWD:/overlay:ro" ghcr.io/nearform/lastlight-agent:<version>
check /overlay`.

## Staying current with upstream

A fork is yours: core's later fixes to the built-in do not flow into it. To see
what changed, run, in the overlay:

```bash
lastlight fork <workflow> --upstream-diff
```

It prints a unified diff between the built-in at the version you forked
(`forkedFrom.version`) and the current built-in, or "up to date". Apply what you
want by hand, then bump your fork's version. To start over from the current
built-in instead, `lastlight fork <workflow> --force` (your edits are lost).

## Persona and prompt edits

1. Fork the asset (`agent-context`, `classifier`, or `<workflow> --with-assets`).
2. Edit the copy under `instance/…`.
3. Commit + push the overlay, then `lastlight server restart agent` (no image
   rebuild needed).
4. Confirm with `lastlight server status` (lists forked/overridden assets) and
   the dashboard `/config` view.

## Common targets

- Workflows: `build`, `pr-fix`, `pr-review`, `issue-triage`, `issue-comment`,
  `repo-health`, … Run `lastlight fork` to see the live list.
- Persona: `soul.md` (voice/identity), `rules.md` (hard rules), `security.md`
  (security posture).
