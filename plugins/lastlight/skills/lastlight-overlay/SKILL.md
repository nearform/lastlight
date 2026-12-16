---
name: lastlight-overlay
description: Create or customize a Last Light deployment OVERLAY (the private instance/ repo) — scaffold it, then fork built-in prompts, skills, or the agent persona (agent-context), and tune config, so a deployment can override them. Use when the user wants to "create a Last Light overlay / instance repo", "customize a workflow", "override a prompt or skill", "change the agent's persona/soul/rules", or tune a deployment's config without forking the whole codebase. A server's workflow STEPS can't be changed or added from an overlay yet — this skill says what can. For first-time server install use lastlight-server.
version: 1.3.0
tags: [lastlight, overlay, instance, fork, workflows, customization]
---

# Create & customize a Last Light overlay

Last Light keeps per-deployment customization in a private **overlay** at
`instance/`, layered over the packaged defaults at startup. The overlay can hold
`config.yaml`, `secrets/`, and overrides of prompts (`workflows/prompts/`),
`skills/` and `agent-context/`. An overlay copy **shadows the built-in by
logical name**, so you only fork what you want to change.

> **Workflows themselves are not overlay assets on a server.** Every workflow
> runs on the durable engine, as TypeScript compiled into the image. The server
> runs **no workflow YAML** from an overlay: a forked or new
> `instance/workflows/<name>.yaml` changes no step, and a workflow that exists
> only there is classified, routed and then **refused at dispatch** ("workflow
> YAML no longer runs"). Never write one for a server. To change what a
> workflow does, change what it reads — its prompts, its skills, the persona,
> and `config.yaml` (models, variants, approval gates, `gate`, `fix`, `review`,
> crons, `disabled.*`). Adding or reshaping a workflow from an overlay
> (TypeScript workflows in `instance/workflows/*.ts`) is planned but not built.
> The one exception is an **evals workspace**: its harness also defaults to the
> durable engine, but `lastlight-evals run --engine yaml` still runs workflow
> YAML, overlay copies included.

These are host-local file operations on the working directory (resolved from
`--home` → `LASTLIGHT_HOME` → saved `serverHome` → `~/lastlight`).

## 1. Scaffold or adopt the overlay

```bash
lastlight server setup
```

This scaffolds/adopts the working directory: clones the core repo if needed, then
**creates a fresh overlay** (scaffold + optional private `gh repo create`) or
**clones an existing** overlay repo — your choice at the prompt. It also symlinks
`instance/docker-compose.override.yml` and saves the working dir for later
`lastlight server …` commands.

Read **`references/overlay-layout.md`** for the full directory shape and how the
layering/merge rules work (arrays replace, maps deep-merge, overlay wins by
name).

## 2. Tune non-secret config

Edit `instance/config.yaml` to set `managedRepos`, and optionally override
`models`, `variants`, `routes`, `approval`, `gate`, `fix`, `review`,
`crons`, `disabled.*`. These are how a deployment tunes a workflow's behaviour. Secrets stay in
`instance/secrets/.env` (never in config.yaml).

### Model setup

Two halves — the **credential** (env) and the **model choice** (config):

1. **Provider API key → `instance/secrets/.env`.** Set the key matching the
   provider you'll use, e.g. `ANTHROPIC_API_KEY=…` (or `OPENAI_API_KEY`,
   `OPENROUTER_API_KEY`, … — see the repo's `src/providers.ts` for the full
   registry). Keys are env-only, never in `config.yaml`.
2. **Model choice → `config.yaml` `models:` map.** `default` is the model every
   agent phase uses unless overridden; add per-task keys to override individual
   phases or the cheap helpers:

   ```yaml
   models:
     default: anthropic/claude-sonnet-5-5      # every phase, provider/model form
     architect: anthropic/claude-opus-4-8      # a specific phase
     classifier: anthropic/claude-haiku-5-5            # the intent-routing helper
     screener: anthropic/claude-haiku-5-5              # the prompt-injection screener
   ```

   Keys are `provider/model` strings. A per-task entry wins over `default`.
   `classifier` / `screener` are the cheap one-shot helpers — when unset they
   fall back to the first configured provider's fast model (Anthropic Haiku when
   `ANTHROPIC_API_KEY` is set), **not** `default`, so routing stays cheap unless
   you deliberately pin it. `variants:` sets reasoning effort per task the same
   way. See `references/overlay-layout.md`.

## 3. Fork built-in assets to customize them

Use `lastlight fork` — it copies a built-in prompt, skill or persona file into
`instance/` so your edited copy shadows the default. Read **`references/forking.md`** for exactly what each fork
copies and the editing workflow.

> **No core checkout needed.** The defaults it forks *from* ship inside the
> `lastlight` package, so this works from any overlay — including a **Last Light
> Evals** workspace (run it from the workspace root to target `./instance`, or
> from inside `./instance`). You only need `lastlight server setup` (which clones
> core) when you're standing up a deployment, not to fork into an existing overlay.

```bash
lastlight fork                     # list forkable workflows + agent-context + classifier (marks what's already forked)
lastlight fork <workflow>          # copy every prompt & skill a workflow uses (NOT its YAML, except in an evals workspace)
lastlight fork agent-context       # copy soul.md / rules.md / security.md (the persona)
lastlight fork agent-context soul.md   # just one persona file
lastlight fork classifier          # copy the base intent-classifier prompts (classifier.md + classify-adds-info.md)
#   add --force to overwrite an existing overlay copy; --home <dir> to target a specific working dir
```

> **Routing / the intent classifier.** The classifier prompt is composed from a
> forkable base (`workflows/prompts/classifier.md`) plus each built-in
> workflow's own category text. To retune *how* free-text is routed,
> `fork classifier` and edit the base. Don't add an overlay workflow YAML to
> create a new intent: the router would route to it and dispatch would refuse
> it. See `references/forking.md`.

Then edit the copied files under `instance/…`.

## 4. Apply

- **Config-only or overlay-asset edits** (committed to the overlay): take effect
  with `lastlight server restart agent` — no image rebuild.
- If the overlay is a separate git repo, commit + push there first, then restart.

```bash
lastlight server status            # shows forked/overridden assets + version drift
lastlight server restart agent
```

## Done when

The overlay exists with the intended `config.yaml` and any forked assets under
`instance/`, `lastlight server status` lists the overrides, and the agent has
been restarted to apply them. Report which assets were forked and where they live.
