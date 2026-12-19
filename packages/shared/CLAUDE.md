# lastlight-shared

The published **`lastlight-shared`** package — light modules used by **both** the
`lastlight` CLI and `lastlight-core`, factored out so the CLI never needs an edge
to core.

**Dependency invariant:** depends only on `lastlight-workflow-engine` (plus small
leaf libs — `@earendil-works/pi-ai`, `yaml`, `chalk`, `@clack/prompts`). It must
**never** gain an edge back to `lastlight-core` (dep-cruiser gate).

## Modules (`src/`)

```
providers.ts          The provider + OAuth registry — the canonical list of
                      `provider/model` prefixes and their env keys (PROVIDERS +
                      OAUTH_PROVIDERS). Single source of truth for "which env var
                      unlocks which provider". Imported by core's runtime + the CLI.
                      Also the ENDPOINT-OVERRIDE layer (issue #373):
                      resolveProviderRegistry(overrides) applies a deployment's
                      `providers:` block over those defaults — moving a built-in
                      to a gateway, or adding a provider the registry has never
                      heard of — and returns the ProviderRegistry core installs
                      process-wide at config load. Pure and total: no overrides
                      resolves byte-for-byte to the shipped registry. It lives
                      here for the usual reason — core needs it at runtime and
                      the CLI needs it offline, for the setup wizard's gateway
                      option and its URL validation.
oauth.ts              Shared OAuth token helpers (store shape, refresh/persist)
                      for the subscription-login providers.
config-types.ts       Shared config TypeScript types (the overlay/runtime config
                      shape), plus the `fix:` / `dependencies:` / `review:`
                      policy blocks (issues #251/#252) and their shipped
                      defaults (defaultFixConfig / defaultDependenciesConfig /
                      defaultReviewConfig). Those three are here for a sharper
                      reason than the rest: they are REPO-SETTABLE, so
                      repo-config-schema.ts below — compiled into the CLI as
                      well as core — has to know their shape and their defaults
                      to clamp against. Core's normaliser and the repo-layer
                      clamps therefore agree by construction, not by two
                      hand-maintained copies.
untrusted-yaml.ts     parseUntrustedYaml — `yaml`'s parse() for repository-supplied
                      text (`lastlight.yml`, core's lockfile check): refuses more
                      than 100 anchors + aliases before any alias resolves, a
                      duplicate key (one linear pass; yaml's own `uniqueKeys`
                      check is quadratic and is off) and any `__proto__` key.
                      Operator overlay YAML keeps the plain parser.
repo-config-schema.ts The PURE half of the per-repository `.lastlight/` config
                      layer (issue #180): the operator bounds (RepoConfigPolicy,
                      DEFAULT_REPO_CONFIG_ALLOW_KEYS, the 200-file / 2 MiB caps),
                      path classification (repoLayerPathKind, isRepoWorkflowPath),
                      the file guard (sanitizeRepoFiles), the config guard
                      (parseRepoConfigYaml, sanitizeRepoConfigLayer), the merge
                      (mergeLayer, resolveRepoConfig) and the RepoConfigWarning
                      vocabulary. No fs, no network, no runtime config.
                      One rule governs almost every validator in here: a repo
                      may only ever be MORE conservative than the operator. The
                      exception is `notifications` (which Slack channel this
                      repo's digest goes to) — routing has no more/less
                      conservative direction, so the validation here is about
                      SHAPE only. What bounds it: the layer is always read from
                      the DEFAULT BRANCH, so a PR cannot redirect the bot's
                      output, and core uses a repo's channel only when the
                      operator allows it (`slack.allowedRepoChannels`, or the
                      repo's own `slack.repoChannels` entry).
                      Its `channel: null` is meaningful ("send me nothing") and
                      is distinguished from an absent key by PROVENANCE, which
                      is why that one leaf is flattened to a dotted
                      `"slack.channel"` key in `RepoConfigSources`. Approval
                      gates are the other exception: `approval` (every run) and
                      `autonomy.gates` (the repo's autonomous runs only — the
                      one repo-settable autonomy key) take `true` OR `false`,
                      so a repo may clear an operator's gate; the default-branch
                      trust rule is what keeps a PR from lifting the gates on
                      the agent reviewing it. `fix` / `dependencies` /
                      `review` stay one-way — a loosening leaf is DROPPED with
                      a `policy-downgrade` warning, and dropping is the clamp
                      (the base carries the operator's value, so the dropped
                      leaf resolves to exactly it). Leaves that even a one-way
                      clamp would get wrong are operator-only and answer
                      `key-not-allowed`: fix.escalateModelAfterAttempt (spend),
                      dependencies.minSettledChecks (a max() clamp would weld
                      the escape hatch shut for a repo with no CI), and
                      review.analysis (the review evidence pipeline — spend,
                      with no more-conservative direction at all) and
                      review.triage (the depth pass, #378 — spend in BOTH
                      directions). Those two are also the only NESTED leaves
                      outside `notifications`, so `review`'s provenance is
                      flattened to dotted keys (`analysis.enabled`,
                      `triage.enabled`) by `nestedSourceMap`.
                      `shapeMerged` is TOTAL over the three blocks — a base
                      built before they existed, or the CLI's empty offline
                      base, still yields a complete policy leaf-by-leaf, so no
                      consumer carries its own "if undefined then".
                      It lives HERE because both consumers need identical
                      answers and only shared is reachable by both: core at
                      runtime (`apps/server/src/config/repo-config.ts` owns the
                      impure half — fetch, TTL cache, unpack — and re-exports
                      this wholesale) and the CLI offline (`lastlight repo config
                      validate`), which may never gain an edge to core.
                      `mergeLayer` is also THE definition of Last Light's config
                      merge semantics — core's `config-resolve.ts` re-exports it
                      rather than carrying a copy, so the repo layer can never
                      acquire precedence the operator's layers don't have.
                      Exported both from the barrel and as the
                      `lastlight-shared/repo-config-schema` subpath.
sandbox-profiles.ts   Sandbox profiles (issue #179): parseSandboxProfiles (the
                      `sandbox.profiles` / `defaultProfile` / `repoProfiles`
                      validator the boot AND `server update` run),
                      resolveSandboxProfile (repo → repoProfiles →
                      defaultProfile → stock), isProfileName (the repo layer's
                      `sandbox:` sanitizer), and the host build's pure half:
                      the two generated Dockerfiles, profileToolEnv,
                      profileBuildHash and the image-contract script. Here so
                      core and the CLI refuse and build identically.
                      `readOverlaySandboxProfiles` (core-pin.ts) reads it off
                      an overlay's config.yaml for the CLI.
pi-config.ts          The operator's `pi:` block (config of the pi agent every
                      turn runs): parsePiConfig (strict; the boot fails on a bad
                      key) and isProjectTrusted — whether a run's checkout may
                      supply its own `.pi/` config (`pi.trustProject`: false by
                      default, true, or a repo list; never a fork PR's head).
                      Also the rest of the block: codemode, toolSearch,
                      settings, mcp.servers (stdio/http, `${VAR}` secrets, OAuth),
                      extensions and per-workflow overrides — parsed over the
                      overlay's pi/settings.json + pi/mcp.json (core reads the
                      files and passes them in), with every refusal that needs
                      no backend or catalog; resolvePiForWorkflow (the per-
                      workflow run config core freezes at dispatch),
                      mcpTokenEnvName, toRunServer (oauth → a bearer-token
                      placeholder) and assertPiWorkflowsRegistered (run by
                      core's boot checks).
                      Operator-only: repo-config-schema.ts refuses a repo's `pi`
                      key even when allow-listed. Here so the CLI can validate an
                      overlay offline.
sandbox-services.ts   The dependency-service domain model (a repo-declared test
                      postgres/redis a phase runs against): PortMapping,
                      ServiceSpec, ServiceSet, ImageAllowlist, parseServiceSpec.
                      PURE — no fs, no network, no framework types. It says what
                      a phase WANTS; the sandbox adapters decide how, exactly as
                      EgressPolicy does. Here rather than in core because the CLI
                      validates `.lastlight/` offline and may never gain an edge
                      to core — the same reason repo-config-schema.ts is here,
                      which imports it for the `services:` sanitizer.
                      ServiceSet is an AGGREGATE, not a list: services share the
                      sandbox's network namespace, so a phase has one flat port
                      space and a collision is invisible to any per-item
                      validator. Admission is partial by design — a rejected
                      service is dropped and reported, never thrown.
                      Note ImageAllowlist's polarity is the INVERSE of
                      RepoConfigPolicy.allowedModels: absent/null/empty permits
                      NOTHING, because a service image is arbitrary code pulled
                      onto the operator's infrastructure.
test-support/         TEST-ONLY, exported as `lastlight-shared/test-support`
                      (never from the barrel). `fake-github.ts` is the in-process
                      fake GitHub REST API (seeded fixtures, recorded mutations,
                      App installation + token endpoints) that BOTH the evals
                      harness (`apps/evals`) and core's e2e harness
                      (`apps/server/tests/e2e/`) drive. `fake-git-data.ts` is
                      its git half: given `gitRemote` (a real bare repo), the
                      fake serves branch refs and GraphQL
                      `createCommitOnBranch` by building the commit there, so
                      `github_publish` works end to end (STALE_DATA included).
                      Here because shared is
                      the one package both can reach without an edge to core;
                      node built-ins only, so it adds no runtime dependency.
core-pin.ts           readCorePin() — resolve the overlay's `deploy.version` core
                      pin (a git tag/ref). Read host-side by the CLI's server
                      lifecycle and in-container for the drift banner.
overlay-assets.ts     Enumerate overlay vs core asset overrides/additions.
overlay-workflow-files.ts  Overlay TypeScript workflows (#435 Phase 6): which
                      files are workflows (`overlayWorkflowFiles`) and each
                      one's source hash (`overlaySourceHash`: the file plus its
                      relative-import closure). Here so core's boot loader and
                      the CLI's `lastlight workflow graph` compute the same hash.
overlay-bootstrap.ts  Overlay-repo scaffolding (detectGh, scaffoldOverlayFiles,
                      bootstrapOverlayRepo) used by `lastlight server setup`.
workflow-loader.ts    Layer-aware asset loading (overlay wins by logical name;
                      built-ins are the fallback): prompts, scripts, skills,
                      agent-context and crons (`crons/*.yaml`). Workflow YAML
                      is no longer read (#435 Phase 3): an overlay's top-level
                      `workflows/*.yaml` fails the boot naming the file and
                      `OVERLAY_WORKFLOWS_PLAN`; a `kind: cron` one gets a
                      pointer to `crons/`. The layer-dependent half is
                      `createAssetResolver(layers, disabled, opts)`; the
                      module-level exports (loadPromptTemplate, resolveSkillPaths,
                      loadAgentContext, getCrons, …) are a thin facade over one
                      built from the last `configureWorkflowAssets` call. A
                      caller composes a PER-RUN stack with `getAssetLayers()` +
                      `makeLayer("repo", …)` + `getDisabledAssets()` rather than
                      mutating the globals — concurrent runs share the process.
                      `repo` layers are asset-only (their `workflows/*.yaml` are
                      skipped) and, under `agentContextAdditiveOnly`, may only
                      ADD agent-context files; drops surface as `AssetWarning`s.
cron-schema.ts        `CronSchema` — the shape of one `crons/<name>.yaml`.
index.ts              Public barrel.
```

## Commands

```bash
pnpm --filter lastlight-shared build
pnpm --filter lastlight-shared typecheck
```
