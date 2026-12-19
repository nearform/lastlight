# Contributing to Last Light

Thanks for your interest in contributing! Last Light is an open-source GitHub
maintenance agent: it triages issues, reviews PRs, monitors repo health, and
builds features through an Architect → Executor → Reviewer cycle.

Agent steps run on [`agentic-pi`](packages/agentic-pi) inside a sandbox, and
in-process chat runs on
[`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai).
A TypeScript harness in [`apps/server`](apps/server) wires them to webhooks,
cron and the state layer. It is provider-agnostic: `LASTLIGHT_MODEL` sets the
default model, and the registry in `packages/shared/src/providers.ts` is the
provider wiring.

## Getting Started

1. Fork the repository
2. Clone your fork
3. `pnpm install` from the repo root — one lockfile for the whole workspace
4. Build the workspace packages. `pnpm install` does not build them, and
   `lastlight-core` imports `lastlight-shared` et al. through their `dist/`:

   ```bash
   pnpm turbo run build --filter='lastlight-core^...'
   ```

5. Copy `apps/server/.env.example` to `apps/server/.env` and fill it in
   (GitHub App id/key/installation, webhook secret, one model provider key).
   See [README.md](README.md) for what each value is.
6. `pnpm dev` — server plus dashboard, with hot reload. `pnpm --filter
   lastlight-core dev:server` / `dev:dashboard` run one at a time.
7. Create a branch for your changes

Node is pinned in `.nvmrc` (22); the root `package.json` `engines.node` holds
the exact floor.

Workflow runs need a sandbox backend. The default (`gondolin`) wants QEMU plus
HVF on macOS or KVM on Linux; `LASTLIGHT_SANDBOX=docker` wants Docker and a
one-time `pnpm sandbox:build`; `LASTLIGHT_SANDBOX=none` runs unsandboxed and is
for trusted local iteration only.

## Before You Open a PR

```bash
pnpm check   # lint + typecheck + build, THEN the test suites two at a time
```

`pnpm check` covers the main CI sequence: lint, typecheck and build, then the
test suites two at a time. CI additionally restores Turbo's cache, sets
`VITEST_MAX_WORKERS`, and runs three jobs `pnpm check` does not — workflow-graph
compatibility on PRs, the Postgres/S3 integration suites, and the scripted
end-to-end scenarios (`pnpm --filter lastlight-core test:e2e`). One package at a
time is `pnpm --filter <pkg> test` / `typecheck` / `build`; the root
`package.json` and [`CLAUDE.md`](CLAUDE.md) list the rest.

- Keep PRs focused — one feature or fix per PR.
- Commit messages use Conventional Commits for non-merge commits
  (`fix(dispatch): …`, `docs(jira): …`), matching the existing log.
- Don't commit secrets (`.env`, `*.pem`, tokens). Deployment-specific config
  belongs in a gitignored `instance/` overlay, never in the tree.

## Where Things Live

| What | Where |
|------|-------|
| Agent skills | `apps/server/skills/<name>/SKILL.md` |
| Workflow prompts | `apps/server/workflows/prompts/*.md` |
| Workflow shell steps | `apps/server/workflows/scripts/<workflow>/*.sh` |
| Workflows (TypeScript, durable) | `apps/server/workflows/<name>.ts` |
| Bot persona, rules, security policy | `apps/server/agent-context/{soul,rules,security}.md` |
| Cron schedules | `apps/server/crons/*.yaml` |
| Default config | `apps/server/config/default.yaml` |
| Rebuild-grade spec | `apps/server/spec/*.md` |
| Docs site (lastlight.dev) | `apps/www` |
| CLI | `packages/cli/src` |
| Shared modules (providers, overlay/config helpers) | `packages/shared/src` |
| Durable workflow kernel | `packages/workflow-engine` |
| Deterministic PR analysis | `packages/code-facts` |
| Eval harness | `apps/evals` |
| Claude Code plugin (skills) | `plugins/lastlight/` (its manifest: `plugins/lastlight/.claude-plugin/plugin.json`; the root `.claude-plugin/marketplace.json` lists it) |

The per-package `CLAUDE.md` files are the day-to-day dev guides — start with
[`apps/server/CLAUDE.md`](apps/server/CLAUDE.md) for the runtime, architecture,
env vars and deployment.

## What to Contribute

- **Skills** — new or improved agent skills in `apps/server/skills/`. Read
  [`docs/agents/writing-skills.md`](docs/agents/writing-skills.md) first: it is
  the authoring contract (loading model, completion criteria, pruning).
- **Workflows** — new phases, prompts or shell steps. Workflows are TypeScript
  that exports a `defineWorkflow(...)` definition; see
  [`apps/www/src/pages/docs/workflows/authoring.astro`](apps/www/src/pages/docs/workflows/authoring.astro).
  Three generated artifacts are checked in and must follow the source. Editing a
  prompt's or skill's *contents* needs none of them; changing which prompts or
  skills a built-in declares, or editing its TypeScript, does:

  | Change | Regenerate | Committed output |
  |---|---|---|
  | a built-in's `assets` declaration (prompt paths, skill names) | `UPDATE_WORKFLOW_ASSETS=1 pnpm --filter lastlight-core test tests/workflows/workflow-assets-manifest.test.ts` | `apps/server/workflow-assets.json` |
  | a built-in's TypeScript | `pnpm --filter lastlight-core sources` | `apps/server/workflow-sources/` |
  | a durable port's steps | `pnpm --filter lastlight-core graphs` | `apps/server/workflow-graphs/` |

  The test suite fails on drift for all three. CI separately diffs each port's
  graph against your base branch for compatibility — a step removed where a
  parked run could have recorded it fails the build.
- **Review & triage rules** — `apps/server/agent-context/rules.md` and the
  rubric in `apps/server/skills/code-review/`.
- **CLI, dashboards, docs site, evals** — see the table above.
- **Bug fixes** — if something isn't working as expected.

## Skill Format

Skills live at `apps/server/skills/<name>/SKILL.md` with YAML frontmatter and a
markdown body:

```markdown
---
name: my-skill
description: One line — the trigger. ≤1024 chars, front-loaded.
version: 1.0.0
tags: [github, code]
---

# Skill Name

## Procedure
## Verification
```

- `name` and `description` are **required**; `version` and `tags` are optional.
- No `metadata.hermes` blocks and no `disable-model-invocation: true` — the
  first is dead Hermes-migration cruft, the second hides the skill from the
  catalogue and stops the agent reaching it on its own.
- Add `chat: true` to expose the skill to the in-process chat path. Chat has no
  checkout and no shell, and its `read_skill` tool returns only `SKILL.md` —
  never the skill's helper files.
- A skill may only rely on another skill's files if the same phase stages both
  (`pr-review` and `code-review` are staged together; `skills: [...]` in the
  workflow declares it). Anything a skill needs in a phase that doesn't stage
  the other must be carried in its own text, with a lockstep warning — see the
  cross-reference note in `apps/server/skills/pr-review/SKILL.md`.
- Skills run **autonomously**: never wait for a maintainer reply inside a run.
  Post a comment and end the run instead.

## GitHub Access

The old `mcp-github-app` server is gone and GitHub is no longer reached through
MCP at all. Inside a sandbox, use agentic-pi's `github_*` tools (the extension in
`packages/agentic-pi/src/extensions/github/`) — never `gh`, `curl` or raw HTTP
for the API. For code, read the local checkout with `git`/`read`/`grep` rather
than pulling diffs and file contents back through the API. (Working on
`nearform/lastlight` itself, from your own machine, `gh` is correct — see
[`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md).)

Operators can also point an instance at third-party MCP servers through the
overlay (`instance/pi/mcp.json` or `pi.mcp.servers` in `config.yaml`). A skill
must never assume one is configured — say so explicitly if it needs a specific
server, and degrade gracefully when the tool is absent.

## Code Style

- **TypeScript everywhere** in the workspace: strict mode and ESM. Node packages
  use `.js` extensions in relative imports; the Vite-built dashboards use
  bundler resolution and omit them.
- **Never `console.*` for operational output.** `lastlight-core` uses the
  structured logger (`logger("component")` then `log.info(msg, { field, err })`);
  `lastlight-shared` and `lastlight-workflow-engine` are pino-free and take an
  injected `LoggerPort`. Console output is for CLI-facing UX (the `lastlight`
  binary, and shared's interactive overlay-bootstrap prompts).
- **State schema changes touch both dialects** — `src/state/schema/sqlite.ts`
  *and* `src/state/schema/pg.ts`, then regenerate both. See
  [`apps/server/src/state/CLAUDE.md`](apps/server/src/state/CLAUDE.md).
- **Respect the import boundaries.** `scripts/lint-import-boundaries.mjs` runs
  inside `typecheck` for core, CLI, workflow-engine and code-facts, enforcing
  things like "the CLI never imports core" and "the engine's only external is
  zod". Shared is not covered by a rule set, so its "never import core" invariant
  rests on review.
- Shell scripts: `#!/usr/bin/env bash` with `set -euo pipefail` for
  operator-facing scripts under `apps/server/scripts` and `apps/server/deploy`.
  The workflow step scripts in `apps/server/workflows/scripts` are `#!/bin/sh`
  and usually `set -u` only — each header states its **Output contract** (what
  it writes, and whether its exit code is a verdict), so read that before
  editing one.
- Skills: checkable completion criteria, pitfalls, and verification.

## Documentation

Docs live in two surfaces that a code change can silently invalidate:

1. **`apps/server/spec/*.md`** — the rebuild-grade contract. At build time
   `apps/www/scripts/sync-spec.mjs` copies these into the site and they render
   under `/spec/` (it skips the directory's GitHub-facing `README.md`; the site's
   own landing page replaces it).
2. **`apps/www/src/pages/docs/*.astro`** — hand-written pages, plus the
   homepage and `/comparisons/*`, which make countable claims that go stale.

Update both in the same commit as the change. If you drive Claude Code in this
repo, a `docs-check` `PreToolUse` hook nudges it before a `git commit` that
stages doc-affecting paths with no `spec/` edit. It is a nudge, not a gate, and
it only inspects staged paths — it won't catch a TypeScript-only workflow change
or anything on the site. Bypass it with `LASTLIGHT_SKIP_DOCS_CHECK=1` when a
change genuinely needs no docs.

## Testing

```bash
pnpm --filter lastlight-core test                                    # the core suite
pnpm --filter lastlight-core test tests/workflows/workflow-assets-manifest.test.ts  # one file
pnpm --filter lastlight-core test:e2e                                # scripted end-to-end
```

The default suite includes integration tests but excludes `tests/e2e/**`, which
has its own scripted-model, fake-GitHub harness. Both need the workspace build
from step 4 first; `test:e2e` additionally shells out to the code-facts CLI, so
build that too: `pnpm --filter lastlight-code-facts build`.

For changes to skill or workflow *behaviour* rather than code, the eval harness
in [`apps/evals`](apps/evals) runs real workflows and skills against fixture
datasets with a mocked GitHub — see its
[README](apps/evals/README.md). That is the replacement for the old "try it in a
real session" advice.

## Getting Help

Questions and ideas go to
[Discussions](https://github.com/nearform/lastlight/discussions); bugs and
feature requests go to [Issues](https://github.com/nearform/lastlight/issues).

## Security

Please don't open a public issue for a vulnerability. Report it privately
through a [GitHub security advisory](https://github.com/nearform/lastlight/security/advisories/new) —
the reporter and the maintainers collaborate there, and publication is a
separate step.

## License

By contributing, you agree that your contributions will be licensed under the
[MIT License](LICENSE).
