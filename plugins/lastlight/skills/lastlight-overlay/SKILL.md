---
name: lastlight-overlay
description: Create or customize a Last Light deployment OVERLAY (the private instance/ repo) — scaffold it, fork a built-in workflow (its TypeScript) or write a new one, fork prompts, skills, or the agent persona (agent-context), and tune config, so a deployment can override them. Use when the user wants to "create a Last Light overlay / instance repo", "customize / fork a workflow", "add / write a new workflow", "change what a workflow reacts to (its triggers)", "override a prompt or skill", "change the agent's persona/soul/rules", or tune a deployment's config without forking the whole codebase. For first-time server install use lastlight-server.
version: 1.6.0
tags: [lastlight, overlay, instance, fork, workflows, customization]
---

# Create & customize a Last Light overlay

Last Light keeps per-deployment customization in a private **overlay** at
`instance/`, layered over the packaged defaults at startup. The overlay can hold
`config.yaml`, `secrets/`, and overrides of prompts (`workflows/prompts/`),
`skills/` and `agent-context/`. An overlay copy **shadows the built-in by
logical name**, so you only fork what you want to change.

> **Workflows are TypeScript.** An overlay `instance/workflows/<name>.ts`
> exporting `definition` (from `defineWorkflow`) **replaces** the built-in of
> that name, or adds a new workflow; `lastlight fork <workflow>` writes the
> starting point. Workflow YAML is gone: any `instance/workflows/<name>.yaml`
> makes the server **refuse to boot**, naming the file (a `kind: cron` file is
> told to move to `crons/<name>.yaml`). Short of forking, change what a
> workflow reads: its prompts, its skills, the persona, and `config.yaml`
> (models, variants, approval gates, `gate`, `fix`, `review`, crons,
> `disabled.*`, and `workflows.<name>:` options).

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
`models`, `variants`, `approval`, `gate`, `fix`, `review`, `crons`,
`disabled.*`, `workflows.<name>:` (a workflow's options), `sandbox.profiles`
(sandbox images with a team's toolchain — `tools: [rust@1.83]` / `apt: [...]`
built on the host, or a prebuilt `image:` scaffolded by `lastlight fork sandbox
<name>`; repos pick one with `sandbox: <name>` in `.lastlight/lastlight.yml`,
or assign them with `sandbox.repoProfiles`; see
https://lastlight.dev/docs/sandbox-profiles). (`routes:` is retired:
which workflow reacts to what is each workflow's `on:`; fork it to change that.) These are how a deployment tunes a workflow's behaviour. Secrets stay in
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

### pi agent: MCP servers, codemode, extensions

The `pi:` block gives every agent turn (or one workflow's) MCP servers,
codemode, tool search, pi settings and custom pi extensions. All off by default;
operator-only (a repo's `.lastlight/` can't set it).

```yaml
pi:
  codemode: { enabled: false }
  toolSearch: false
  mcp:
    servers:
      docs: { command: docs-mcp, args: [--stdio], env: { DOCS_KEY: "${DOCS_KEY}" } }   # stdio
      example: { url: https://mcp.example.com/mcp, headers: { Authorization: "Bearer ${EXAMPLE_TOKEN}" } }
      sentry: { url: https://mcp.sentry.dev/mcp, oauth: {} }   # harness signs in; turns get only the token
  extensions: [my-tools]          # instance/pi/extensions/my-tools.ts (or my-tools/index.ts)
  workflows:
    pr-review: { codemode: { enabled: true }, mcp: { servers: [sentry] } }   # MCP servers are opt-in: a workflow gets only those it lists
```

- Secrets: always `${VAR}` (never bare `$VAR`; `$$` is a literal `$`), with
  the value in `instance/secrets/.env`. A literal in a credential-looking
  header / env var / URL is refused, as is `!command`. `LASTLIGHT_*` /
  `GITHUB_*` / `GIT_*` names are reserved, and so is any model or web-search
  key (`ANTHROPIC_API_KEY`, a `providers:` key, `TAVILY_API_KEY`, …): give the
  server its own.
- Files: `instance/pi/settings.json` and `instance/pi/mcp.json`
  (`{ "mcpServers": {…} }`) are bases; config.yaml wins (servers by name).
- Refused at boot: unknown keys, `type: sse`, `oauth` on stdio, `oauth` plus an
  `Authorization` header, a missing extension file, an unknown workflow or
  server name, two server names differing only by `-`/`_` or case, a non-https
  server URL (http only on loopback), a URL on a non-loopback IP or metadata
  name, any `settings` key outside the allowlist (`retry`, `compaction`,
  `branchSummary`, `thinkingBudgets`, `codemode`, `transport`,
  `httpIdleTimeoutMs`, `websocketConnectTimeoutMs`, `steeringMode`,
  `followUpMode`, `images`), stdio servers on `gondolin`/`none`, loopback URLs or a non-443 port
  on `docker`/`smol`/`kubernetes`, extensions on `kubernetes`.
- On docker/smol/kubernetes an http server's host joins the egress allowlist;
  on docker apply with `lastlight server update`. On gondolin/none the MCP
  client runs in the harness and nothing joins. A stdio server's command must
  be in the sandbox image (use a sandbox profile).
- An `oauth` server needs a one-time sign-in after deploy: dashboard Config →
  Connections → Connect, or `lastlight mcp login <server>` (`--paste` if the
  server only accepts localhost redirects; `lastlight mcp list` shows state).
  Until then turns run without it. The callback is
  `<PUBLIC_URL>/oauth/mcp/callback`, so `PUBLIC_URL` (or `DOMAIN`) must be the
  address the browser reaches. `oauth.clientSecret` is a `${VAR}` too. Every run
  acts as whoever signed in: advise a service account, never a person's own.
- Docs: https://lastlight.dev/docs/pi-config

## 3. Fork built-ins to customize them

Use `lastlight fork`: it copies a built-in workflow's TypeScript, or a prompt,
skill or persona file, into `instance/` so your copy replaces or shadows the
default. Read **`references/forking.md`** for exactly what each fork copies,
the version rule for an edited workflow, and `--upstream-diff`.

It needs no core checkout: the CLI ships the built-ins it forks from, at its
own version, so it works offline in an overlay repo on a laptop (keep the CLI
at the release you deploy). Run it from inside the overlay, or from a workspace
that contains one (an evals workspace's root targets `./instance`).
`--home <core checkout>` reads a local checkout's built-ins instead (core
development).

```bash
lastlight fork                     # list forkable workflows + agent-context + classifier (marks what's already forked)
lastlight fork <workflow>          # its TypeScript → instance/workflows/<workflow>.ts (version "<v>-fork.1")
lastlight fork <workflow> --with-assets    # … plus the prompts + skills it declares
lastlight fork <workflow> --upstream-diff  # what changed in the built-in since the fork
lastlight fork agent-context       # copy soul.md / rules.md / security.md (the persona)
lastlight fork agent-context soul.md   # just one persona file
lastlight fork classifier          # copy the base intent-classifier prompts (classifier.md + classify-adds-info.md)
#   add --force to overwrite an existing overlay copy; --home <core checkout> to fork from a checkout into its instance/
```

> **Routing / the intent classifier.** The classifier prompt is composed from a
> forkable base (`workflows/prompts/classifier.md`) plus each registered
> workflow's `classification`. To retune *how* free-text is routed,
> `fork classifier` and edit the base; a forked or added workflow brings its own
> category. See `references/forking.md`.

Then edit the copied files under `instance/…`. An edited workflow needs a
version bump on every change (the server refuses to boot otherwise).

## 3b. Change a workflow's code, or add one

To add a step to a built-in, change its triggers (`on:`), or write a workflow
of your own, read **`references/authoring.md`**. It covers the file rules
(one workflow per top-level `workflows/<name>.ts`, helpers in a subdirectory,
imports from what Last Light has installed), a complete added workflow with
its `workflows.<name>:` options, when logic belongs in `ctx.step` versus a
sandbox script, script steps (`workflows/scripts/`, single-line `env`,
multi-line data via `files:`), the run vars a workflow can read, the `on:`
matchers and guards, the check, the
deploy, what happens to runs in flight, PR-lock queueing, and measuring a fork
with evals. Write the file, run the check, then deploy (step 4).

## 4. Apply

- **Config-only or prompt/skill/persona edits** (committed to the overlay):
  take effect with `lastlight server restart agent`, no image rebuild.
- **Workflow (`workflows/*.ts`) edits**: deploy with `lastlight server update`.
  Before restarting anything it typechecks them inside the release's agent image
  (`lastlight-workflows check`) and stops with `file:line` errors if they fail,
  leaving the running version up; then it extracts their graphs for the
  dashboard. The scaffolded `.github/workflows/validate.yml` runs the same check
  on every overlay pull request.
- If the overlay is a separate git repo, commit + push there first.

```bash
lastlight server status            # shows forked/overridden assets + version drift
lastlight server restart agent     # config / asset edits
lastlight server update            # workflow edits (checked in-image first)
```

## Done when

The overlay exists with the intended `config.yaml` and any forked assets or
workflows under `instance/`, `lastlight server status` lists the overrides, and
the change is applied (restart for config/assets, `server update` for
workflows). Report which assets and workflows were forked or added, where they
live, and each workflow's version.
