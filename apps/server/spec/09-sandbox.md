---
title: "Sandbox"
order: 9
description: "Where all agent work happens. The agentic-pi runtime, gondolin/docker/none backends, the SNI-peek egress firewall, the built-in GitHub and web-search tools, LLM provider routing, and per-run GitHub App token downscoping."
---

## Purpose

Every workflow step from [Workflow Engine](/spec/06-workflow-engine)
that runs an agent or a command does so by calling into this layer. The Sandbox is
the security boundary: it isolates the agent from the host, applies a
default-deny network egress policy, downscopes the GitHub App token to
what the workflow's profile allows, and hands each agent turn the one
model credential its model needs so the agent can actually reason.

The [Chat](/spec/11-chat) path does *not* go through this layer — it
runs in-process. Everything else does.

## Execution model: agent inside the boundary

Last Light puts the **entire agent process inside the isolation
boundary** — the `agentic-pi` runtime, its reasoning, and every tool it
calls (`bash`, `read`, `edit`, `write`, network egress) all run on the
inside. The harness mints a downscoped token and passes the turn's model
credential *into* the sandbox; the sandbox enforces default-deny egress from the
outside. This is deliberately **not** the tools-in-sandbox model, where
the agent runs on the host and only its write-capable tool calls are
marshalled out (e.g. via `docker exec`). Wrapping the runtime instead of
each tool keeps containment structural: there is no host-side code path
an agent tool could escape through, so a `read`-profile triage run cannot
reach the host even if a prompt injection convinces it to try. See
[ADR-0001](https://github.com/nearform/lastlight/blob/main/docs/adr/0001-agent-in-sandbox.md)
for the decision and the rejected alternative.

## Public contract

```ts
// src/engine/agent-executor.ts
export async function executeAgent(
  prompt: string,
  config: ExecutorConfig,
  opts?: {
    taskId?: string;
    onSessionId?: (sessionId: string) => void;
    githubAccess?: GitSandboxAccess;
  },
): Promise<ExecutionResult>;
```

`ExecutorConfig` (defined in `packages/workflow-engine/src/core/types.ts`,
re-exported through `src/engine/github/profiles.ts`) carries:

| Field | Meaning |
|---|---|
| `cwd?` | Agent's working directory |
| `model?` | Provider/model — e.g. `anthropic/claude-sonnet-5-5` |
| `variant?` | Reasoning effort — `off | minimal | low | medium | high | xhigh` |
| `sandbox?` | Backend — `docker` (the packaged default) / `gondolin` / `smol` / `none` / `kubernetes` |
| `sessionsDir?` | Where the JSONL event log lands |
| `unrestrictedEgress?` | Opt out of the strict allowlist |
| `webSearch?` | Enable agentic-pi's web tools for this phase |
| `webSearchProvider?` | Force a specific provider (Tavily / Brave / Exa) |
| `agentContextDir?` | Legacy — a single `agent-context/` directory. Accepted for call-site compatibility and ignored by `loadAgentContext`, which resolves layer-wise |
| `agentContext?` | **The run's already-composed agent context (persona + rules).** Set by the runner when a repo layer applies; used verbatim, handed to the agent as text on every backend (issue #180 — see "Agent context" below) |

`ExecutionResult` (`profiles.ts`) returns `success`, `output`,
`turns`, `error`, `durationMs`, `sessionId`, `costUsd`, token counts,
`stopReason`, and — where the backend can measure it — the sandbox's
`cpuSeconds` / `peakMemoryBytes` / `memoryLimitBytes` (see "Resource usage").

### Stopping a turn early (`signal`)

`executeAgent` and `executeCommand` take an optional `signal: AbortSignal`
(and so does each turn of a `withAgentSession` session). The durable workflow
runtime (#435) sets it from the step's abort signal, which fires when the run
is cancelled or the step times out.

- **Already aborted:** nothing runs. No token is minted and no sandbox is
  provisioned. The result is `success: false`, `stopReason: "aborted"`.
- **Aborted mid-turn:** the adapter stops the work through the same kill path
  its own timeout uses (`src/sandbox/abort.ts`). An agent turn returns
  `stopReason: "aborted"` and records no error telemetry. A command exits
  `130`. The sandbox is still disposed as usual, and a shared session stays
  usable for its next turn.

| Backend | What an abort does |
|---|---|
| `docker` | Sends `SIGTERM` to `agentic-pi run` inside the container (a best-effort `docker exec`, bounded at 5 s), so it can stop its stdio MCP servers, then kills the `exec` client — the same on a timeout. Killing the client alone signals nothing in the container. |
| `smol` | Kills the `exec` client. As with a timeout, a process it started inside the VM runs until the machine is disposed (the end of the bracket, or the session's close). |
| `kubernetes` | Deletes the turn's pod (the pod is the turn). An aborted command skips the exit-status poll. |
| `gondolin`, `none` | Aborts the agentic-pi session (`run({ signal })`). The running tool call is killed and no further model turn starts. A host command's process group is killed. |

A `claude-code` turn does not observe the signal yet. It stops at its own
timeout, or when the sandbox is disposed.

## Backends

Five backends, all behind the **Sandbox port** (`src/sandbox/sandbox.ts`):
`provision` / `stageSkills` / `runAgent` / `runCommand` / `dispose`. The
`sandboxFor(backend, opts)` factory returns `DockerSandbox`, `SmolSandbox`,
`InProcessSandbox` (`mode: gondolin | none`, so it covers two backends),
`KubernetesSandbox`, or the test-only `FakeSandbox`. Each adapter owns its
isolation mechanism and translates the intent-only `EgressPolicy` to its own
controls.

`provision()` returns three paths, and the third is not derivable from the
other two: `hostWorkspaceDir` (the workspace **root**, as this process sees
it), `agentCwd` (the directory the agent/command process runs in, as the
*sandbox* sees it), and `hostAgentCwd` — that same directory addressed from
the harness. On a pre-cloned workflow the cwd is `<workspace>/<repo>`, one
level below the root, so a harness-side reader of what a phase wrote needs
the exact directory rather than its parent; that one level is what
[pr-review's `site-review` branch briefs](/spec/06-workflow-engine#the-site-review-fan-out) resolve against, so
the phase that writes a file and the harness that reads it share one base by
construction. **On `kubernetes` `hostAgentCwd` — like `hostWorkspaceDir` — is
an in-pod path that does not exist on the harness host**, so a caller must
read a failure there as *not available on this backend*, never as *the file
is absent*.

The **orchestrator** (`src/engine/executors/orchestrator.ts`) drives any
adapter through that port: `withSandbox` brackets provision → work → dispose,
and `runSandboxedAgent` / `runSandboxedCommand` hold the skill staging,
build-artifact stage/harvest, the `RunResultAccumulator` + shim +
`recordPiEvent` event loop, and the single converged fallback path — written
once, over shared building blocks in `src/engine/executors/shared.ts`.
`executeAgent` / `executeCommand` (`agent-executor.ts`) mint the token, build
the env, and delegate. (This replaced the per-backend `executeDocker` /
`executeSmol` / `executeInProcess` twins.)

### Boot check of the backend

`startServer` checks the configured backend before it opens the state
database (`sandboxBackendPreflight`, `src/sandbox/backend-preflight.ts`):

- **`docker`** — the Docker daemon must answer (`docker info`) and the
  `lastlight-sandbox:latest` image must be on the host. Either missing fails
  the boot (exit 78) with a message naming the fix and
  `LASTLIGHT_SANDBOX=gondolin` as the local-development alternative (`none`
  for evals), instead of failing every agent phase later.
- **`gondolin`, `none`** — never refused, but a `warn` is logged when the
  process runs inside a container (`/.dockerenv`) or with
  `NODE_ENV=production`: these backends run agent tooling on the harness host
  and are for local development and evals only.
- `smol` and `kubernetes` are not checked here.

The probes are replaceable in tests (`startServer({ testing: { sandboxProbes } })`).

### `gondolin` — local development only

> **Not a security boundary for untrusted repositories.** Only the agent's
> `read` / `write` / `edit` / `bash` tools run in the VM. File search, the
> GitHub tools (and the host git they run), `bash` / `script` command phases
> and, with `pi.trustProject`, project extensions run in the harness process
> on the host. Use gondolin (and `none`) for local development and evals;
> production uses `docker`.

Agentic-pi's QEMU micro-VM. Invoked in-process via the `agenticRun()`
call inside `InProcessSandbox.runAgent` (`src/sandbox/sandbox.ts`,
`mode: gondolin`). The agent's working directory is
the host worktree mounted at `/workspace` inside the VM. Network
isolation is at the VM layer — agentic-pi's HTTP interceptor 502s any
outbound request whose host isn't on `allowedHttpHosts` (each allowlist
host plus its `*.` form; see [gondolin enforcement](#gondolin-enforcement)).

### `docker` — container backend (default, production)

Spawns a Docker container via `DockerSandbox` (`src/sandbox/docker.ts`).
The container runs `agentic-pi run --sandbox none` internally — the
isolation comes from the container plus the egress firewall, not from
agentic-pi's VM. Container name: `lastlight-sandbox-{taskId}-{uuid}`.

- Worktree bind-mounted at `/home/agent/workspace`.
- **No other part of the data volume.** The workspace is the volume's
  `sandboxes/<taskId>/` subpath, and that is all of it the sandbox sees: the
  agent runs as the harness's own UID (10001), so file modes could not keep
  the state DB, `auth.json`, `proxy/` or other runs' transcripts out. No mount
  is derived from anything inside the workspace — a `.git` file's `gitdir:`
  pointer included — so the workspace and the caches below are the only mounts.
- `/cache` — the target OWNER's package-manager download cache, a named
  volume per GitHub owner (`pkgCacheVolume`: `lastlight_pkg-cache-<slug>-<hash>`,
  prefix overridable with `LASTLIGHT_PKG_CACHE_VOLUME_PREFIX`), with
  `npm_config_cache`, `npm_config_store_dir` (pnpm), `YARN_CACHE_FOLDER` and
  `UV_CACHE_DIR` pointed into it. Per owner rather than one for the host
  because the sandbox writes it while running repository code and a package
  manager trusts some of what it finds there (the pnpm store index, the yarn
  classic cache): shared across owners, one owner's repository could plant
  package content another owner's sandbox installs. Mounted, with its env,
  under the same rule as `/repo-cache` below (`pkgCacheFor`: one pre-cloned
  repo, not a fork PR); without it each package manager keeps its default
  cache in the agent's home. The old shared `lastlight_pkg-cache` volume is no
  longer mounted (`LASTLIGHT_PKG_CACHE_VOLUME` is ignored, with a warning).
- `/repo-cache` — the target repo's OWN toolchain download cache, a named
  volume per repo (`repoCacheVolume`: `lastlight_repo-cache-<slug>-<hash>`,
  prefix overridable with `LASTLIGHT_REPO_CACHE_VOLUME_PREFIX`), with
  `CARGO_HOME`, `GOMODCACHE`, `GRADLE_USER_HOME` and
  `MAVEN_OPTS=-Dmaven.repo.local=…` pointed into it. Per repo rather than on
  `/cache` because these caches hold content that runs (a Gradle `init.d`
  script, a Cargo `config.toml` `rustc-wrapper`, an unverified Maven jar),
  where npm/pnpm/yarn/uv check each tarball against the lockfile hash: shared,
  one repo's agent could plant code that runs in another repo's sandbox.
  Mounted only when the phase pre-clones one repo and is not a fork PR
  (`repoCacheFor`): a fork's head runs in a workspace labelled with the base
  repo, so it would otherwise seed code into the base repo's later
  `repo-write` phases. `docker volume rm` one to reset a repo's cache.
- **Cache volume pruning** (`src/sandbox/cache-volume-prune.ts`). Docker keeps
  no last-use time for a volume and its labels are fixed at creation, so
  `createTaskSandbox` writes the time of each cache volume it mounts to
  `$STATE_DIR/cache-volume-use/<volume>`. The hourly sandbox sweep (docker
  backend) lists the volumes with either cache prefix and runs
  `docker volume rm` on each whose stamp is older than 30 days; a volume with
  no stamp (it predates the record) is stamped then, so it gets the full 30
  days. Docker refuses to remove a volume a container uses, and such a volume
  keeps its stamp for the next sweep.
- Network: `lastlight_sandbox-strict`, or `lastlight_sandbox-open` for an
  `unrestrictedEgress` phase (both internal — no host route; see
  [docker enforcement](#docker-enforcement--sni-peek)).
- DNS: `--dns 172.30.1.10` (strict) or `--dns 172.30.2.11` (open).
- Memory: `--memory 8g --memory-swap 8g` by default (`SANDBOX_MEMORY_LIMIT`).
- CPU: `--cpus`, half the host's cores (at least one) by default
  (`SANDBOX_CPUS`).
- Disk: where the storage driver enforces it (overlay2 on xfs with `pquota`,
  btrfs, zfs, devicemapper; probed once per process by `docker info` and a
  throwaway `docker create`), `--storage-opt size=20g` caps the writable layer
  (`SANDBOX_DISK_SIZE`). Elsewhere (overlay2 on ext4, the containerd image
  store, which accepts the option and ignores it) `/tmp` is a sized tmpfs
  instead (`--tmpfs /tmp:rw,exec,nosuid,nodev,size=2g`, `SANDBOX_TMP_SIZE`; `exec`
  because docker mounts a `--tmpfs` `noexec` unless told otherwise; its pages
  count against the memory cap), and the rest of the writable layer, the
  workspace (a subpath of the data volume) and the cache volumes are bounded
  only by the host disk.
- Hardening: `--cap-drop ALL` plus only `CHOWN`, `DAC_OVERRIDE`, `FOWNER`,
  `SETGID` and `SETUID` (the root entrypoint chowns the workspace and caches,
  clears a `.ready` an earlier phase may have left in a sticky directory, then
  drops to `agent` with gosu; `agent` processes hold no capability),
  `--security-opt no-new-privileges` (gosu works under it: it calls
  `setuid`/`setgid` as root rather than exec'ing a setuid binary), and
  `--pids-limit 4096` (`SANDBOX_PIDS_LIMIT`). Dependency service containers
  and forwarders get `no-new-privileges`, `--pids-limit 1024` and
  `--cap-drop ALL`; a service keeps only `CHOWN`, `DAC_OVERRIDE`, `FOWNER`,
  `SETGID`, `SETUID`, `SETPCAP` and `NET_BIND_SERVICE` (what a database
  entrypoint needs to chown its data directory and drop to its own user; never
  `NET_RAW` on the shared sandbox network), a forwarder none, and a 64 MB
  memory cap.
- Timeout: the phase's `timeout_seconds`, else `sandbox.agentTimeoutSeconds`
  (1800 in `config/default.yaml`; no code default); runs longer are killed.
- Image: the lean `lastlight-sandbox:latest` (`sandbox.Dockerfile`) by
  default — built `FROM` the shared `lastlight-sandbox-base:latest`
  (`sandbox-base.Dockerfile`: `node:24-slim` as the default Node, with `fnm` for
  on-demand version switches when a repo pins one via `.nvmrc` / `.node-version`
  (fetched from nodejs.org, on the egress allowlist) — no extra Node versions are
  pre-baked — plus `python3`, `semgrep`/`gitleaks`, and `uv`; every download is
  pinned to a version and SHA-256 in `packages/code-facts/toolchain.json` and
  checked by `deploy/fetch-pinned.sh`). The base
  holds the heavy, stable toolchain; each leaf image adds only a thin agentic-pi
  (vendored from the workspace via a `pnpm deploy` bundle built in the
  Dockerfile) + agent-context + entrypoint tail, so ordinary releases don't
  rebuild the sandbox images. The shared `/cache` package-manager volume
  is mounted with `npm_config_cache`/`YARN_CACHE_FOLDER`/`UV_CACHE_DIR` pointed
  at it; `UV_PYTHON_DOWNLOADS=never` pins `uv` to the baked-in `python3` so it
  never fetches an interpreter off-allowlist. An agent step with
  `sandboxImage: "qa"` runs instead on
  `lastlight-sandbox-qa:latest` (`sandbox-qa.Dockerfile` — `FROM` the shared
  `lastlight-sandbox-base:latest`, so Chromium is a cached child of the stable
  base and survives ordinary releases; adds Playwright + a pinned Chromium
  baked at build time for the browser-QA
  path, and `ffmpeg` for the `demo` workflow's video-compositing step
  (`skills/demo/scripts/compose-demo.sh` transcodes the Playwright screen
  recording into a titled, size-capped mp4 — all offline); the egress allowlist
  never permits the Playwright CDN, so nothing is fetched at runtime). Both
  image names are fixed constants in
  `src/sandbox/images.ts`; `qaImageAvailable()` there backs `ctx.host`, which
  `sandboxAvailable(ctx, name, { requires: "docker", image: "qa" })` reads to
  skip a browser-QA phase (a non-failing skip) when that image isn't built,
  so browser QA degrades gracefully on a lean host. Built only when QA is
  enabled — build the shared base first, then the leaves: from the repository
  root, `pnpm sandbox:build` (base, then `sandbox`) and `pnpm sandbox:build-qa`
  (base, then `sandbox-qa`). Both run compose as `docker compose -f
  apps/server/docker-compose.yml --project-directory .`, because the compose
  file's paths are relative to the repository root.

### `smol` — micro-VM (smolvm), experimental

> **Spike / opt-in.** Not the default; enable with `LASTLIGHT_SANDBOX=smol`.
> Local-only: needs a host hypervisor (Apple Silicon Hypervisor.framework /
> Linux KVM) and the `smolvm` CLI on `PATH`. Verified against smolvm 1.2.5.

Structural peer of `docker`: Last Light owns the boundary via `SmolSandbox`
(`src/sandbox/smol.ts`), a wrapper over the **smolvm CLI** (`machine
create/start/exec/delete`), and runs `agentic-pi run --sandbox none` inside the
micro-VM. Isolation is a real kernel (libkrun), so it's stronger than a
container; the driver is the CLI because the embedded Node SDK is unpublished
and doesn't expose the egress allowlist.

- Worktree bind-mounted at `/workspace` — smolvm's special path, so the host
  dir is shared directly (no `virtiofs` carve-out other targets get). A
  boot-time probe (`resolveHostWorkspace`) confirms the host-side path and the
  harness clones/stages into it.
- **Image** (`SMOLVM_IMAGE`, default `lastlight-sandbox:latest`): smolvm's `-I`
  accepts a local `docker save` archive (`./img.tar`) or rootfs dir as well as
  a registry ref. The archive form needs no registry, so it loads offline under
  the strict allowlist — the locally-built sandbox image is consumed via
  `docker save lastlight-sandbox:latest -o img.tar`.
- **Egress**: native per-machine `--allow-host`, sourced from the same
  `egress-allowlist.ts`. No coredns/nginx sidecars. **Caveat:** smolvm resolves
  each host to IP(s) *at VM start* and aborts `create` on an unresolvable
  entry, so apex-only entries with no A record (e.g. `githubusercontent.com`)
  are pre-resolved and dropped. The filter is therefore **IP-pinned, not
  apex+subdomain** like docker (SNI) / gondolin (`host` + `*.host`) — `--allow-host
  github.com` does not cover `api.github.com` or rotating CDN IPs. A faithful
  policy would enumerate concrete subdomains; this is a known spike gap. An
  `unrestrictedEgress` machine is never a bare `--net`: smolvm's filter takes
  allow rules only, so it gets one `--allow-cidr` per block of the public IPv4
  space (`publicCidrsV4`, the complement of `reserved-ranges.ts`), which keeps
  it off private, loopback, link-local and metadata addresses.
- **Output**: stdout lines are capped like docker's (`createLineSplitter`).
- **Secrets** (`GITHUB_TOKEN`, and per agent turn its model credential)
  injected via `--secret-env GUEST=HOST` so values never appear on the argv.
- `SMOLVM_BIN` overrides the binary path; `smolAvailable()` self-skips when
  absent. Teardown is `machine delete -f`.

### `kubernetes` — Kubernetes backend, in development

> **In development, not yet the default.** Enable with
> `LASTLIGHT_SANDBOX=kubernetes`. See
> [`deploy/k8s/README.md`](https://github.com/nearform/lastlight/blob/main/apps/server/deploy/k8s/README.md)
> for the cluster prerequisites and a ready-to-apply manifest set.

Runs each workflow phase as its own bare Pod via `KubernetesSandbox`
(`src/sandbox/k8s/kubernetes-sandbox.ts`) — a structural peer of `docker`
and `smol` behind the same `Sandbox` port, using per-namespace Pod
isolation instead of a shared host. `KubernetesSandbox` is a thin
orchestrator: it wires the collaborators that own the real work —
`WorkspaceProvisioner` (PVC vs `emptyDir`), `RunSecrets` (creds/prompt
Secret lifecycle), `EgressEnsurer` (the `CiliumNetworkPolicy` pair), and
the free functions in `pod-lifecycle.ts` (wait/stream/reap) — behind the
same `provision` / `stageSkills` / `runAgent` / `runCommand` / `dispose`
shape every other backend implements.

#### Pod lifecycle

Each `runAgent`/`runCommand` call becomes exactly one Pod, built by
`buildPodManifest` (`pod.ts`) and driven through `pod-lifecycle.ts`'s free
functions:

1. **Create** — `runPod` (`kubernetes-sandbox.ts`) creates the run's Secret(s)
   first (a Pod naming a missing Secret fails to start — see Credentials),
   builds the manifest, then calls `createNamespacedPod`. A `403 exceeded
   quota` rejection is caught and rethrown as a typed `QuotaExceededError`
   (see Concurrency below) instead of surfacing as an ordinary failure; on any
   other create failure the already-created Secret(s) are best-effort deleted
   so a rejected create never orphans one.
2. **Wait for container start** — `waitForContainerStart` polls
   `readNamespacedPodStatus` (budget ~180×1s ≈ 180s — sized for a cold pull of
   the ~400 MB sandbox image straight from GHCR to a node with no
   Spegel-mirrored layer yet) until the container leaves `waiting` with a
   non-fatal reason. A fatal `waiting` reason (bad image, config error) or a
   failed clone initContainer fails fast with the real reason instead of
   waiting out the whole budget. This gate exists because the kubelet log
   endpoint 400s until the container has actually started, so it's what makes
   the next step safe to call.
3. **Stream** — `streamPodLog` (`log-stream.ts`) follows the Pod's stdout and
   hands each line to a per-call callback: for `runAgent` that's agentic-pi's
   JSONL event stream (the container runs `agentic-pi run --sandbox none`),
   parsed through the same `parseLine` path the docker backend uses; for
   `runCommand` it's the command's raw stdout, of which the last 256 KiB is
   kept (the docker adapter's `STDOUT_TAIL_BYTES`). Every backend splits
   sandbox stdout with `createLineSplitter` (`src/sandbox/line-splitter.ts`):
   a line past 1 MiB is cut there and marked `…[line truncated]`, the rest of
   it dropped up to its newline, so neither the pending buffer nor a single
   line grows without bound.
4. **Reap** — `dispose()` deletes the Pod (Secrets cascade-GC via ownerRef —
   see Credentials), then `waitForPodGone` polls until the API 404s it
   (budget ~30×1s) before returning, so a sequential next-phase Pod reusing
   the same RWO PVC on a different node never races the still-detaching
   volume (an RWO Multi-Attach failure).

**Bare Pod, not a Job.** The workflow runner already owns run lifecycle —
ledger-driven resume, cancellation, admission — so a Job's own
retry/backoff/TTL semantics would duplicate and fight that. One Pod, created
and deleted by the harness (`restartPolicy: Never`), keeps a single source of
truth for "what's running."

**`activeDeadlineSeconds`** is a wall-clock cap stamped on every Pod
(`runCommand`'s `opts.timeoutSeconds`, or `runAgent`'s factory-level timeout,
from `sandbox.agentTimeoutSeconds` — no code default), so the kubelet itself kills a hung Pod at the budget;
`streamPodLog` resolves once the Pod terminates, so no separate
application-level timeout watchdog is needed.

**Shell commands only, for now.** A bash step runs through `runCommand`: a
template string as `sh -c <cmd>`, and a script file's text as the `sh -c` body
(stdout captured verbatim); a script step's input files are refused. A
`CommandSpec` of kind `script` (an inline js/ts/python program, which no
built-in workflow uses) is **rejected up front** on this backend (`runSandboxedCommand`, `engine/executors/orchestrator.ts`):
the harness stages a script by writing its bytes into the run's host-shared
workspace, which every other backend bind-mounts into the guest — k8s has no
host-shared workspace (skills reach the pod over the HTTP init-fetch channel
below, the agent context in the prompt file's stdin frame), and no channel yet stages the script into the pod,
so the step fails fast with an actionable error rather than letting the Pod hit
`No such file or directory` at runtime. Delivering script bytes into the pod
(mirroring the skill bundle) is a tracked follow-up.

#### Credentials

Every run's secrets travel in a **per-run creds Secret**, created before the
Pod (`RunSecrets.create`, `run-secrets.ts`) and consumed via `envFrom:
[{ secretRef }]` on both the agent container and every init container — never
inline pod-spec env, which is `kubectl get pod -o yaml`-visible (issue #223).
A `runAgent` call also creates a second **prompt Secret** holding the prompt
text (led by the stdin frame: the pi secrets and the agent context — see "pi
configuration"), piped into `agentic-pi run`'s stdin — never a CLI arg
(`ps`-visible) or inline env. The agent container never mounts that Secret: a
`prompt-init` init container (no creds Secret) copies its `prompt` key into an
in-memory emptyDir at `/lastlight/prompt` (mode 0600), and the run script opens
the file, unlinks it, then pipes the open descriptor into agentic-pi
(`{ rm -f /lastlight/prompt; cat; } < /lastlight/prompt | agentic-pi run …`).
agentic-pi reads stdin to EOF before it starts the model, and EOF comes only
once that subshell has exited, so by the time the model's shell (same user,
same container) can run anything the file is gone and nothing holds it open.

- **Cascade GC.** Once the Pod exists, `RunSecrets.patchOwnerRefs` patches
  each Secret's `ownerReferences` to the Pod's uid, so deleting the Pod
  cascades to its Secret(s) automatically; `dispose()` also best-effort
  deletes them directly as a backstop.
- **Hard rule #8: the App PEM never crosses.** Only the harness, host-side,
  holds the GitHub App private key;
  per phase it mints a short-lived scoped installation token via
  `refreshGitAuth()` — identical to every other backend, see [Permissions and
  tokens](#permissions-and-tokens) above — and that minted token, never the
  PEM, is the only GitHub credential written into the creds Secret
  (`GIT_TOKEN`/`GITHUB_TOKEN`), alongside the turn's model credential (an
  agent pod only — a pod runs one turn) and whichever
  skill/agent-context/artifact fetch tokens the run needs. The k8s adapter
  has no code path that mounts, copies, or forwards the PEM into a sandbox
  Pod.
- **`automountServiceAccountToken: false`** on every sandbox Pod — an agent
  has no business calling the Kubernetes API, so it gets no ServiceAccount
  token at all. A compromised agent inside a Pod cannot talk to the API
  server, full stop.

#### Egress

The harness renders a strict/open **`CiliumNetworkPolicy`** pair per
namespace from the *same* `egress-allowlist.ts` every backend reads
(`egress-policy.ts` → `egress-apply.ts`, applied via `EgressEnsurer.ensure`,
once per namespace per harness process). Each sandbox Pod is labeled
`egress-policy: strict|open` (`egressModeFor`, derived from the phase's
intent-only `EgressPolicy.unrestricted`) — the label both policies'
`endpointSelector` match against.

- **Strict** = a DNS-proxy rule (port 53 to kube-dns, with `rules.dns` — the
  proxy is load-bearing: without it Cilium's `toFQDNs` never learns an IP to
  allow) plus the allowlist's `toFQDNs` (apex `matchName` + `*.`-prefixed
  `matchPattern` per host) on 443/TCP. Default-deny everything else. The DNS
  rule names exactly those allowlisted hosts plus the harness endpoint's host
  name, never `*`: the proxy refuses any other lookup, so a strict pod can't
  carry data out in a query kube-dns would forward upstream (the docker strict
  sinkhole's rule). Sandbox Pods resolve with `dnsConfig` `ndots: 1`, so an
  allowlisted name is asked as-is before any cluster search domain is
  appended. Needs validation on a live Cilium cluster.
- **Open** = a DNS rule passing every name (`matchPattern: "*"`) plus a broad `0.0.0.0/0`/`::/0` allow on
  80/443, **minus** an except-list of private, loopback, link-local,
  carrier-grade NAT (`100.64.0.0/10`) and other reserved CIDRs (`0.0.0.0/8`,
  `192.0.0.0/24`, `198.18.0.0/15`, `240.0.0.0/4`, the documentation ranges,
  multicast, and the IPv6 equivalents: ULA, link-local, NAT64, 6to4, …) — the
  SSRF floor. The list is `src/sandbox/reserved-ranges.ts`, shared with the
  docker open firewall and the `allowHosts` validation.
  Because Cilium's DNS proxy only ever permits connecting to an IP a Pod was
  *allowed to resolve*, a hostname whose A record points into private space
  is unreachable even in open mode (the docker backend's open firewall gets the
  same result by resolving the name itself and refusing reserved answers).
- Both policies add a **`toEndpoints` identity rule** scoping sandbox→harness
  traffic to the harness Pod's namespace + labels on the harness port — an
  identity selector, not a CIDR hole — so a sandbox Pod (under either egress
  mode) can always reach the three HTTP channels below.

**Current mechanism, not a permanent hard requirement.** Applying a
`CiliumNetworkPolicy` needs the `cilium.io` CRD verb on the harness's Role. On
a cluster where it's missing (no Cilium, or the verb isn't granted),
`EgressEnsurer.ensure` catches the resulting `403`, logs one warning per
namespace, and the run proceeds on the cluster's default network posture
instead of failing — no regression, just no enforcement; the identical code
enforces the moment the RBAC verb exists. A CNI-agnostic egress path (a plain
`NetworkPolicy` plus an out-of-band forward proxy, or a Gateway API
implementation) is a tracked follow-up, not yet built — see
`deploy/k8s/README.md`'s requirements matrix, which frames Cilium the same
way: today's implementation, not a design commitment.

#### Workspace

Two shapes, chosen per run by whether `provision()` receives a pre-clone
descriptor (`WorkspaceProvisioner`, `workspace-provisioner.ts`):

- **No pre-clone descriptor** → an ephemeral `emptyDir`, nothing touched
  cluster-side.
- **A pre-clone descriptor** → a stable **per-(repo,PR) RWO PVC**, named
  `ws-<slug of taskId>-<sha1(taskId)[0..8]>` (`pvcNameFor`; the hash keeps
  two workspace keys apart after the slug folds case and punctuation or
  truncates to 63 chars; claims from before the hash are left to the idle
  sweep), created once
  (404-then-create) and **reused by every later Pod for that PR** — RWO is
  safe because only one sandbox Pod per PR runs at a time. The agent's cwd
  becomes `<WORKSPACE_DIR>/<repo>`, the path the clone initContainer writes
  into.

The **clone initContainer** (`buildCloneInitContainer`, `init-clone.ts`) does
the checkout: shallow-clones the PR branch (falling back to cloning the
default branch and cutting the branch locally, for a build-style first run
with no remote branch yet). Owner/repo/branch/cwd/base/runId — the branch name
is attacker-controlled for an external PR — arrive as `sh` positional args
(`$1`..`$7`) to a fixed script, never interpolated into shell text, the same
command-injection-safe contract `run-agent-script.ts` uses.

**A reused checkout is untrusted.** An earlier phase's agent (or the PR code it
ran) could write the PVC checkout's `.git/`, and the init container runs git
with the next phase's credentials. So every `git` in the script is a shell
function adding `HOST_GIT_SAFE_ARGS` (`host-git.ts`: hooks and fsmonitor off,
no `ext::`, no credential helpers, no submodule recursion, no signing), and,
before any git touches an existing checkout (the same-run preserve path
included), the script ports `sanitizeAgentGitDir`: a tampered layout (the
checkout or `.git` a symlink or not a directory, symlinked config / objects /
refs / hooks / info, `commondir`, object alternates, a `HEAD` / `index` /
`packed-refs` / `shallow` that is not a regular, singly-linked file, a symlink
or special file under `refs/` or `objects/`) is discarded and cloned again;
otherwise `.git/config` is rebuilt from a template (core basics, origin
pinned to `https://github.com/<owner>/<repo>.git`, the plain
`+refs/heads/<b>:refs/remotes/origin/<b>` refspecs it had, the head branch's
tracking), `.git/hooks` is emptied, `.git/info/attributes` removed, and the
index and operation state deleted as the host sanitizer does (the refresh's
`checkout -f` builds a fresh index; the same-run path runs `read-tree HEAD`).

**Reuse is marker-gated**, mirroring the host `prePopulateWorkspace`
(`src/sandbox/index.ts`). When the PVC already holds a checkout (`.git`
exists) the script compares a `<WORKSPACE_DIR>/.lastlight-run` marker (stamped
with the owning run id, kept outside the repo so `git clean` can't touch it)
against the run id passed as argv. The marker is on the agent-writable PVC, so
it is read only as a regular, non-link file of at most 128 run-id characters
(a FIFO is never opened; anything else reads as a different run), and the
stamp unlinks whatever is there before writing:

- **Same run** (marker matches, or no run id) → **preserve** the checkout — HEAD,
  the index and the work tree are left exactly as they are. Each workflow phase
  is its own Pod against the shared per-(repo,PR) PVC, so a later phase must read
  what an earlier one wrote (the architect's `plan.md`, the executor's edits) —
  an unconditional refresh would destroy that handoff. The one thing this path
  *does* refresh is `origin/<base>` (`ensure_base`, below): it writes
  remote-tracking refs only, so it cannot disturb the uncommitted scratch the
  path exists to keep. It is deliberately **not** paired with `reset_scratch` —
  this is not a new run.
- **Different run** (a fresh run reusing the PR's dir) → **refresh the head**:
  `git fetch` the head ref, `checkout -B` + `reset --hard` to it, then
  `git clean -fdx -e node_modules` (keeping the dependency tree warm). This is
  best-effort — a failed fetch preserves the existing checkout rather than
  leaving a half-reset tree — and closes the stale-checkout gap where a re-review
  after new commits reviewed the old head.
- **Different run + `recreateFromBase`** (a workflow declaring
  `workspace: per-target-recreate`; `build` is the sole packaged member, issue
  #153) → discard the
  stale checkout and re-clone the default branch, cutting the feature branch
  locally off it, so a re-triggered incomplete build starts again off current
  `main` rather than a stale feature branch. That covers the LOCAL checkout
  only: the branch NAME comes from the issue, so an earlier run that published
  and failed left the same name on GitHub with its own commits, and the new
  run's `github_publish` refuses (the remote tip is not in its history) and
  tells the agent to reset onto it — resurrecting the stale work after all. So
  before a durable `per-target-recreate` run's first admission, the bridge's
  `onStart` (`src/engine/stale-build-branch.ts`) deletes that remote branch
  when nothing on it is anyone else's: no open pull request has it as head and
  every commit beyond the base is the bot's own (`botLogin`; commits made by
  `github_publish` carry that author). A human commit, an open PR or commits it
  could not read keep the branch, with a warning. Never a reset: force-moving
  an open PR's head to the base reads as merged. Best-effort; a GitHub failure
  starts the run anyway. Same on every backend, being a GitHub API call.

For PR-diff workflows the base branch (`PrePopulateSpec.baseBranch`, threaded
into the clone init) is fetched as a real `origin/<base>` ref and both refs are
deepened until they share a merge-base (depth 50 → 500 → `--unshallow`), so
`git diff origin/<base>...HEAD` — the three-dot PR diff the review agent and
post-review anchor against — resolves. `ensure_base` runs on **every** path:
the fresh clone, the different-run refresh, *and* the same-run preserve.

> **Nothing inside the checkout may run `git fetch --depth N`.** A
> depth-limited fetch writes `.git/shallow` **even into an already-complete
> clone**, re-cutting history N commits back from the base tip — which severs
> the merge base on any PR that forked further back, and silently undoes the
> ladder above. This is not hypothetical: the packaged `pr-review` skill
> instructed exactly that (`git fetch origin <baseRef> --depth 50`, a leftover
> from before `ensureBaseAvailable` existed), and it ran in six of seven agent
> phases per review. The agent's three-dot diff then died with *"no merge
> base"* and it fell back to two-dot — which contains every commit the base
> picked up since the PR forked, none of which the author wrote. Measured over
> 50 real PRs, 9 diverge from their base, one at 6125 files against 3.
> A phase that needs to repair the base must check first
> (`git merge-base origin/<base> HEAD`) and then deepen **both** sides — see
> `post-review.ts`, which records that unshallowing the base alone leaves HEAD
> with no reachable ancestor and the three-dot retry still fails.

That last one is not redundant. Without it `origin/<base>` is frozen at whatever
the run's *first* phase fetched, so a fix phase merging it tens of minutes later
lands a base that is already superseded — which leaves the PR `dirty`, and GitHub
cannot compute a merge ref for a `dirty` PR, so no `pull_request` workflow is
created at all and `checksState` then reads green off whatever commit-status app
is left. `ensure_base` also adds the base to `remote.origin.fetch` (`git remote
set-branches --add`) before fetching, because `--depth` implies
`--single-branch`: without the extra refspec the agent's own `git fetch origin
<base>` moves `FETCH_HEAD` and nothing else, leaving the next `git merge
origin/<base>` on the stale ref. Every fetch passes an explicit `--depth`, since
a bare fetch into a shallow repository can deepen much further than intended.

Best-effort throughout (mirrors the host `ensureBaseAvailable`); skipped for a
`recreateFromBase` run.

RWO-only is a consequence of the reference deployment's storage: the
cluster's block/local `StorageClass` (see `deploy/k8s/README.md`'s
requirements matrix) supports `ReadWriteOnce` but not `ReadWriteMany`, which
pushed the whole design toward a stateless-pod model instead of a shared
harness↔pod volume. `fsGroup: <runAsUser>` +
`fsGroupChangePolicy: OnRootMismatch` on the Pod's `securityContext` lets the
non-root agent UID write a root-owned-by-default PVC mount without paying a
full recursive chown on every reuse. Idle PVCs are bounded by the same
reclaim/sweep machinery covered under Deployment below — there's no separate
workspace-specific cleanup path.

#### Harness↔pod HTTP channels

A sandbox Pod can't see the harness's filesystem, so two things ride the
same pattern: a per-run bearer token minted by the harness, carried into the
Pod's creds Secret, and redeemed against an `/internal/*` route on the
harness's own Hono app.

| Channel | Route | Direction | Token env var | In-pod consumer |
|---|---|---|---|---|
| Skill bundle | `GET /internal/skill-bundle` | harness → pod | `LASTLIGHT_SKILL_TOKEN` | `skills` initContainer (`init-skills.ts`) |
| Build artifacts | `POST /internal/sandbox-artifacts` | pod → harness | `LASTLIGHT_ARTIFACT_TOKEN` | tail of the generated run script (`run-agent-script.ts`) |

- **Skill bundle.** `stageSkills()` tars the phase's resolved skill dirs (core
  or overlay — resolution stays on the harness) via the system `tar` binary
  and registers the bytes under a fresh token in the (injectable,
  TTL-backstopped) `skillBundleRegistry` (`skill-bundle.ts`). The `skills`
  initContainer `curl`s the route with the token and unpacks into a shared
  `skills` emptyDir (`/lastlight-skills`) the agent reads via `--skill <dir>`.
- **Agent context** does not use a channel of its own (an
  `/internal/agent-context` route and init container did, until the delivery
  moved to text): it is the first line of the prompt Secret's file, the same
  stdin frame every container backend uses — see "Agent context" below.
- **Build artifacts.** `runAgent` also mints an artifact-upload token from the
  (injectable) `artifactStore` up front; the generated run script's tail
  (present only when the run has a token) best-effort tars `.lastlight/` and
  `curl -X POST`s it to the route after the agent exits (`|| true` — an
  upload hiccup must never turn a successful agent run into a reported
  failure), bearer-authenticated with the same token pattern in reverse. The
  `artifactStore` is **host-local on every backend** (`LocalArtifactBackend`),
  so the uploaded bytes land at `<sandboxDir>/<taskId>/.lastlight/` on the
  *harness*, not in-cluster — which is why they need harness-side reclaiming
  (see below), independent of the Pod/PVC teardown.
- **Upload limits** (`artifact-store.ts`). Per request: 16 MiB compressed and
  128 MiB decompressed, both counted on the stream. The decompressed tar's
  headers are then walked before `tar -xf`: a sparse member (GNU `S`, or a PAX
  header with `GNU.sparse.*` / `SCHILY.sparse*` / `SCHILY.realsize`) is
  refused outright, as are devices and FIFOs: a sparse member declares a
  logical size far past the bytes it carries, so the stream caps never see it,
  and the upload script (`tar -czf - .lastlight`) never writes one. After
  extraction the logical sizes of the extracted files (a hard link counted in
  full) are summed against the decompressed cap again, and charged to the
  token's running total: at most 256 MiB and 10,000 files per token across all
  its uploads (`maxRunBytes` / `maxRunEntries`, env
  `LASTLIGHT_ARTIFACT_MAX_TOKEN_BYTES` / `LASTLIGHT_ARTIFACT_MAX_TOKEN_ENTRIES`).
  A breach is `ArtifactTooLarge` (HTTP 413) and nothing of that upload is
  stored. Each unpack can hold up to twice the decompressed cap in harness
  scratch space before the token is charged, so a token, and the run it was
  minted for (every token of one `taskId`), has at most one upload unpacking
  and the harness at most four (`maxConcurrentUnpacks`); another is refused
  with `ArtifactBusy` (HTTP 429) rather than queued. The per-run share keeps
  one run from holding every harness slot.

**Host-side artifact reclaim.** Because those bytes are host-local, three paths
reclaim them: the admin cancel route calls `artifactStore.gc(taskId)`
explicitly, and the backstop sweep
(`sweepK8sSandboxes`, below) age/LRU-reaps `<sandboxDir>/<taskId>` for the rest
(cancel-missed / failed / reuse-success) — since the host-dir sweep
(`src/cron/sandbox-sweep.ts`) is disabled on this backend, the k8s sweep covers
that surface too, not just cluster PVCs. Without it, host artifact storage would
grow unbounded on k8s.

All three routes 401 on a missing/wrong/unregistered token and are otherwise
backend-agnostic — with no k8s runs in flight, nothing is ever registered, so
every request is rejected. Each turn's token replaces the last one: a new
skill bundle evicts the previous bundle's token and a new `runAgent` evicts the
previous turn's artifact token before minting its own, so an earlier turn's pod
never holds a token that still resolves. The artifact token is also evicted the
moment its turn's pod has ended, and only an agent pod's creds Secret carries
one: a `runCommand` pod gets no `LASTLIGHT_ARTIFACT_TOKEN`. `dispose()` evicts whichever tokens
remain (skill, artifact) from their registries regardless of success/failure. The `toEndpoints` egress rule (see Egress above) is what
makes all three channels reachable from inside either egress policy.

#### Concurrency

The backend enforces no concurrency cap of its own — the cluster
namespace's `ResourceQuota` is the sole authority, and the app never reads
or tunes its value:

- The harness admits k8s-backend runs freely, gated only by an
  absurdly-high sanity fuse (`K8S_SANITY_FUSE = 1000`,
  `src/workflows/admission.ts`) — a runaway-loop backstop, not a tuned
  concurrency limit.
- Each phase attempts its own Pod create. When the namespace
  `ResourceQuota` is full, the API server rejects the create with
  `403 ... exceeded quota ...` (or, for a compute quota the pod doesn't meter,
  `403 ... failed quota: ... must specify ...`); `isQuotaExceeded`
  (`src/sandbox/k8s/quota.ts`) matches both phrasings and `KubernetesSandbox`
  maps the rejection to a typed `QuotaExceededError`, distinct from every other
  create failure. Sandbox pods declare **requests and limits** (`pod.ts`,
  `sandbox.kubernetes.resources`): requests so a compute `ResourceQuota` can
  meter them and the scheduler can bin-pack, limits so one run can't take a
  shared node's memory or disk. Agent container defaults: requests `cpu 250m`,
  `memory 512Mi`, `ephemeral-storage 1Gi`; limits `memory 8Gi` (the docker
  backend's `--memory 8g`) and `ephemeral-storage 10Gi` (container layer, logs
  and emptyDir volumes), no CPU limit unless configured (docker sets none).
  Init containers (clone, skills, prompt) keep small requests
  (`SANDBOX_INIT_REQUESTS`) and share the agent's limits; service sidecars keep
  their own requests and get the same limits. Both get an explicit `0` request
  for any limited resource they don't request (ephemeral storage), since the
  API server would otherwise default that request to the limit. The per-namespace concurrency
  ceiling stays the quota's job.
- The orchestrator (`src/engine/executors/orchestrator.ts`) catches
  `QuotaExceededError` and stamps the phase result
  `stopReason: "error_quota"` instead of failing the run.
- The durable kernel treats an `error_quota` agent or bash step as deferred
  capacity, not a failure (`withBackpressure` in the engine's
  `durable/context.ts`, beside the usage-limit park): the run parks through
  admission (`admit:<step>:quota:<n>`, `requeueForAdmit`, the row back to
  `queued` and its slot handed back) with a `not_before` backoff of 30 s,
  doubling, at most 5 minutes (`quotaNotBefore`), and once re-admitted the
  step runs again as `<step>:resume:<n>`. The park and the rejected attempt
  are recorded steps, so a replay never re-provisions. A `sandboxSession`
  whose lazy provision is rejected (the orchestrator does not catch that
  throw) parks the same way: `QuotaExceededError` carries
  `stopReason: "error_quota"` and the kernel turns it into the step's result.
  After `MAX_QUOTA_RESUMES` (30, about 2.3 hours of waiting) the rejection is
  returned as the step's result and the workflow decides, as for any failed
  turn. The rejected attempt's `executions` row keeps
  `stop_reason = 'error_quota'`, which the dashboard counts as `deferred`.
  Not covered: a `session.step` (a host-side TS step in a session) that is the
  first to open the sandbox throws the rejection through the step retry policy
  and fails (see [Workflow Engine → Concurrency cap and
  admission](/spec/06-workflow-engine#concurrency-cap-and-admission)).
- The `AdmissionController` (`src/workflows/admission.ts`) runs in a
  **backpressure mode** for this backend
  (`backpressureMode: config.sandbox === "kubernetes"`): it gates
  promotion on `K8S_SANITY_FUSE` instead of `maxWorkflows`, and promotes
  at most **one** queued run per `admitNext()` call — each promotion is
  itself a quota probe (the promoted run parks again, with a longer backoff,
  if the quota is still full), so probing one at a time avoids a burst of
  simultaneously rejected creates. Backlog drains at the periodic sweep
  cadence (15 s) plus real completions, whichever frees a slot first.

Real enforcement needs a namespace `ResourceQuota` object to actually exist —
see `deploy/k8s/sandbox-quota.yaml` for a ready-to-apply example (pod-count
only, paired with a `LimitRange` that supplies defaults for any container
the harness's pod spec leaves without them). Without one applied, the
mechanism is still build- and unit-tested, plus validated against a quota
staged manually via admin cluster credentials (the opt-in `KubernetesSandbox
Plan 6 quota-backpressure` case in
`tests/sandbox/k8s/kubernetes.integration.test.ts`, gated behind
`RUN_K8S_IT=1`).

#### Deployment

See [`apps/server/deploy/k8s/README.md`](https://github.com/nearform/lastlight/blob/main/apps/server/deploy/k8s/README.md)
for the full cluster-prerequisites matrix (RBAC, namespace/PodSecurity, the
`ResourceQuota`+`LimitRange` pair, an RWO `StorageClass`, Cilium, harness
reachability) and the `kubectl apply -k`-able manifest set
(`sandbox-namespace.yaml`, `sandbox-rbac.yaml`, `sandbox-quota.yaml`,
`harness-deployment.yaml`, `configmap.yaml`) that ships in
`apps/server/deploy/k8s/`.

### `none` — in-process

For local development. agentic-pi runs in the harness process with
`cwd` set to the host worktree, no isolation at all. Set via
`LASTLIGHT_SANDBOX=none`.

## agentic-pi invocation

```ts
result = await agenticRun({
  model,
  prompt,
  thinking,
  profile,                  // GitHub access profile — see below
  sandbox: backend === "gondolin" ? "gondolin" : "none",
  sandboxEnv,               // env forwarded into the agent's bash
  githubAuthEnv,            // THIS run's GitHub credential (see below) — never process.env
  cwd: agentCwd,            // the pre-cloned repo (workspace root if not pre-cloned)
  noSession: true,
  skillPaths,               // per-phase skill bundle dirs, absolute (see Skills §)
  noSkills: true,           // the declared skills are the whole list
  freshAgentDir: true,      // an empty pi agent dir per turn (below)
  allowedHttpHosts,         // gondolin: gondolinHostPatterns(allowlist); none: allowlist; unrestricted: ["*"]
  webSearch: config.webSearch === true,
  webSearchProvider: config.webSearchProvider,
  onEvent: (record) => { shim.feed(record); /* ... */ },
  onWarn: (msg) => console.warn(`[agentic] ${msg}`),
});
```

**Invariant: the checkout supplies no pi config (unless the operator trusts it).** pi loads config from two
places besides its arguments: the project (`<cwd>/.pi/` — `settings.json`,
`extensions/`, `mcp.json`, `SYSTEM.md`, `APPEND_SYSTEM.md`, project skills) and
its agent dir (`~/.pi/agent`). Both are refused. The cwd is a checkout of
someone else's branch — a PR head under review — and that config is code and
prompt: an extension runs in the agentic-pi process, which holds the turn's
model credential and GitHub token, and `SYSTEM.md` replaces the system prompt.
pi's SDK treats a project as trusted unless told otherwise; agentic-pi leaves
it **untrusted** by default (`trustProject` / `--trust-project` opts in). Core
passes it only where the operator's `pi.trustProject` names the repo (see
`02-configuration.md` → "The pi agent"), and never for a fork PR's head — the
decision is the orchestrator's (`projectTrustFor`), and every adapter only
forwards it. The agent dir is a **fresh, empty directory per turn**
(`freshAgentDir` / `--fresh-agent-dir`, passed on every backend): in a reused
container a previous phase's `bash` could have written to `~/.pi/agent`, and
on gondolin/none it is the harness host's own, shared by every run. Model auth
is unaffected (the container backends use env credentials, the in-process ones
`authFile`). Context files are a different mechanism and still load:
`AGENTS.md` / `CLAUDE.md` are found by walking up from the cwd whatever the
trust setting — which is why a repo's own `AGENTS.md` is read, and where
agentic-pi slots the harness's agent context (handed over as text, at the
workspace root's position; see "Agent context").
Pinned by agentic-pi's `test/project-trust.test.ts` (each case with a positive
control) and core's `tests/sandbox/fresh-agent-dir.test.ts`,
`tests/config/pi-trust-project.test.ts` and
`tests/engine/orchestrator-project-trust.test.ts`.

### pi configuration (codemode, MCP, extensions)

The operator's `pi:` block (`02-configuration.md` → "The pi agent"), resolved
per workflow and frozen at dispatch as `ExecutorConfig.piConfig`, reaches each
agent turn through `piTurnFor` / `piDelivery` in the orchestrator
(`src/engine/executors/pi-turn.ts`):

1. each `${VAR}` the workflow's servers reference is read from the harness env
   and `registerSecret`ed; one holding a newline, CR or NUL (which docker
   `exec -e` / smol `--secret-env` refuse — every turn would fail) is withheld
   and every server naming it is left out, recorded like a dropped OAuth server;
2. each OAuth server still configured in the live config at the frozen url,
   with the same `scope` / `clientId` / `authServerMetadataUrl` as the frozen
   `oauth` block (else it is left out and recorded), gets a current access
   token, asked for with the url and `oauth` block frozen at dispatch, from the installed
   `McpTokenProvider` (`setMcpTokenProvider`, `src/engine/mcp-token-provider.ts`),
   asked to keep it valid for the turn's timeout plus 300 s, delivered as
   `LASTLIGHT_MCP_TOKEN_<NAME>`. No provider, no token or a throw ⇒ the server
   is left out of the turn, logged, and recorded on the execution. The
   provider is the harness's MCP OAuth service (`src/engine/mcp-oauth.ts`,
   `03-integrations.md` → "MCP OAuth"): it refreshes a token that would expire
   inside that window first, under a per-server lock, and registers the access
   token with the redactor (ephemeral). The token is the ONLY OAuth value a
   turn ever receives — the frozen config carries the `${LASTLIGHT_MCP_TOKEN_<NAME>}`
   reference in the server's `Authorization` header, the value travels on the
   credential channel below like any `${VAR}`, and the refresh token and
   client secret stay in the harness process. A token is not refreshed
   mid-turn; a turn longer than its own timeout plus the margin would see a 401;
3. extensions: docker and smol copy them into `.lastlight-pi/<step>/` under the
   workspace root (mapped to the in-guest path). `none` and gondolin stage
   nothing — pi loads extensions in the HARNESS process on both (gondolin's VM
   runs only the tools), so they get the overlay's own paths: a copy in or
   beside the checkout would resolve bare imports from a `node_modules` the PR
   can plant, and import siblings the agent can rewrite. A file removed from the
   overlay since boot is dropped, not a failed copy. Staging (this bundle and
   the skill bundle) `lstat`s both harness-owned components under the
   workspace root: a `.lastlight-pi` / `.lastlight-skills` (or step directory)
   that is a symlink or a file is unlinked — never followed — and recreated as a
   directory, which is then re-checked by realpath, so the harness's `rmSync` /
   copy never lands outside the workspace and a checkout committing one still
   runs. Only a failed re-check fails the turn (`UnsafeBundlePathError`). A step
   staging nothing touches neither.

| Backend | PiRunConfig (no secrets) | Secret values | Extensions |
|---|---|---|---|
| `none` / `gondolin` | `run({ piConfig })` | `run({ piEnv })` — never `process.env` | `piConfig.extensionPaths` (the overlay's files) |
| `docker` / `smol` | `AGENTIC_PI_PI_CONFIG` in `sandboxEnv` (an `exec -e` argv value) | `piSecrets`: the first line of `agentic-pi run`'s stdin (`--stdin-secrets`) | `--extension <path>`, asserted under the workspace like `--skill` |
| `kubernetes` | `AGENTIC_PI_PI_CONFIG`, in the pod's creds Secret | `piSecrets`: the first line of the prompt Secret's file, piped to stdin (`--stdin-secrets`) | refused at boot (and by the adapter) |

The config JSON holds only `${VAR}` references, which is why it may ride the
argv. **The values never travel as the agent's env on the container
backends**: a process's env is readable at `/proc/<pid>/environ` by the
model's same-UID shell. **Exception — a stdio server's own `env`:** a stdio MCP
server is a child process in the sandbox, running as the agent's UID, and the
values its `env` references become its environment, so the model's shell CAN
read them (`/proc/<server-pid>/environ`; verified against the real image).
Treat a secret given to a stdio server as visible to the agent; prefer an HTTP
server (header or OAuth) for a credential, whose value stays inside the
agentic-pi process. This is allowed (it is common, and the operator's call), and
the boot logs a warning naming each such server (`stdioServersGivenSecrets`,
`src/config/pi-overlay.ts`). With a pi config, the driver passes `--stdin-secrets` and writes one
line of JSON, `{"env":{"NAME":"value",…}}\n` (`src/sandbox/stdin-secrets.ts`;
an empty `env` when there are none), before the prompt; agentic-pi keeps the
values in memory for `${VAR}` resolution. A turn without a pi config gets
neither flag nor frame. The model credential stays in `credentialEnv`, and a
name it carries is left out of the frame (it wins a clash). On kubernetes the
frame rides the prompt Secret, never the creds Secret every container's env
gets; the agent container receives it as a copy the run script unlinks before
agentic-pi reads it (see "Credentials" above), so the model's shell never finds
it. Commands never get the values. A stdio MCP server is refused on the in-process
backends at boot: it would be a process on the harness host. On the container
backends an MCP server's host is on the strict allowlist (see "Egress
firewall"); an http server on a private address is refused at load, and so is
a loopback one there (see "MCP server hosts").

**Recorded on the run.** agentic-pi emits `extension_status` records with
`extension: "mcp"` (`servers: [{ name, state, tools, error? }]`) and
`"codemode"`. The accumulator keeps them in the execution's
`extension_status` JSON (servers bounded to 50, errors to 200 chars, never the
server's config), and the orchestrator adds each server it left out
(`state: "skipped"`, the reason as `error`) — creating the `mcp` entry when
agentic-pi reported none. The dashboard's phase panel shows them.

Pinned by `tests/config/pi-config.test.ts`,
`tests/engine/orchestrator-pi-config.test.ts`,
`tests/sandbox/pi-extensions.test.ts`, `tests/sandbox/docker.test.ts` and
`tests/e2e/pi-config.e2e.test.ts`; the OAuth half by `tests/engine/mcp-oauth.test.ts`, `tests/admin/mcp-routes.test.ts` and `tests/e2e/mcp-oauth.e2e.test.ts` (sign-in through the public callback, a turn reaching a fake OAuth MCP server with the bearer token, refresh before the next turn, per-workflow scoping).

### Agent context

The bot's persona + hard rules reach the agent as **text**, never as a file the
harness writes into the workspace. The runner composes them once per run, off
that run's `AssetResolver` — built with `agentContextAdditiveOnly: true`, which
drops a repo `.lastlight/agent-context/*.md` whose basename an operator-owned
layer already provides — and threads the result as `ExecutorConfig.agentContext`
(issue #180). The orchestrator (`agentContextOpt`) reads it through
`agentContextFor` (the module-level `loadAgentContext()` when no repo layer
applied) and sets `RunAgentOpts.agentContext = { path, content }`, `path` being
`sandboxPathFor("AGENTS.md")` — the workspace root as the agent sees it.

| Backend | How it travels |
|---|---|
| `gondolin` / `none` | `run({ agentContext })` |
| `docker` / `smol` | the stdin frame: `--stdin-secrets` and `{"agentContext":{"path":…,"content":…}}` as the first line (beside `env` when the turn has a pi config) |
| `kubernetes` | the same frame, as the first line of the prompt Secret's file |

agentic-pi places the text in pi's context-file list where the walk up from
`cwd` would have found a file at `path` — before the checkout's own
`AGENTS.md`/`CLAUDE.md`, which still load — and drops anything the walk found
in that directory, so a stale or planted `<workspace>/AGENTS.md` neither
duplicates nor overrides it. The system prompt is byte-identical to the old
written file. **Security-relevant:** the value is used verbatim on every path;
re-composing it in an adapter would drop the repo layer or include it without
the additive-only filter. And the workspace root is agent-writable and reused
across phases, so a host write there would follow whatever link an earlier
phase left in its place — which is why there is none. An empty context sends
nothing. Pinned by `tests/engine/agent-context-delivery.test.ts`,
`tests/sandbox/agent-context-visibility.test.ts` and agentic-pi's
`test/context-file-walk.test.ts`.

**Gate timeout.** Core always passes the run's resolved `gate.timeoutSeconds`
to agentic-pi (`agentic-pi run --gate-timeout <seconds>` on the container
backends, the equivalent run option in-process). agentic-pi has no default: with
the flag set it appends short guidance to the `bash` tool (built-in and the
gondolin `createBashTool`) — installs, builds and full test suites use
`timeout: <gate>`, run as `<cmd> > /tmp/gate.log 2>&1; echo EXIT=$?` so the exit
code is the verdict and the log tail only diagnoses, short timeouts are for
quick commands, and a timed-out gate command is reported as timed out, never
re-run with a larger timeout. Without the flag no gate guidance is added.

**Command policy.** An agent step's `commandPolicy` (see [Workflow
engine](/spec/06-workflow-engine#command-policy)) reaches agentic-pi as the `commandPolicy`
run option in-process, and as JSON in the `AGENTIC_PI_COMMAND_POLICY` env var
on the container backends (docker / smol / kubernetes), set per agent run in
the orchestrator's `sandboxEnv`. agentic-pi registers a `tool_call` extension
that classifies each `bash` call and logs or blocks it; under gondolin the
scratch-dir test compares against the guest mount (`/workspace`), and so does
the `host` class (the guest mount is the whole workspace there; elsewhere it is
the cwd's parent, where the skill bundle is staged). A phase with
no policy sets neither, and nothing is registered.

The `onEvent` callback receives agentic-pi's `EmitterRecord` events —
`session`, `message_end`, `tool_execution_end`, `usage_snapshot`,
`fatal_error`.

**The stream is untrusted.** On the container backends it is agentic-pi's
stdout, and a command the agent runs has the same UID: it can reopen that pipe
through `/proc/<pid>/fd/1` and write records of its own (verified in a
`node:22-slim` container: a child with piped stdio writes a record into its
parent's stdout pipe under `docker exec` and as a container's log). `parseLine`
(`sandbox.ts`) therefore pins the stream to one session, the id of the first
record (the `session` header, or the `sessionId` of whatever came first), and
drops a second `session` header, any record with another or no `sessionId`
(a pre-session `fatal_error` excepted), records without a well-formed `type`,
and `message_end` / `usage_snapshot` records with a negative or non-finite
usage number. Forging is not prevented within the session (its id can be
learned), so no accepted record carries an identity, path or credential the
harness acts on: the session id is pinned, usage can only add cost, and the
rest set this run's final text and stop reason (which the model already
controls) or feed display and telemetry. Running the agent's shell as a UID
separate from agentic-pi's would close the channel; not done yet. The shim (`src/engine/event-shim.ts`) translates them
into Claude-SDK-style JSONL envelopes — see [State §JSONL](/spec/10-state).

## Claude Code runtime

A phase whose model is `claude-code/<model>` runs in the interactive Claude
Code CLI instead of agentic-pi (operator guide:
[`docs/claude-code-runtime.md`](../../../docs/claude-code-runtime.md)). Only an
operator's model reference selects it; no default and no workflow does.

- **Image:** the CLI is opt-in at build time (`INSTALL_CLAUDE_CODE`, which
  compose reads from `LASTLIGHT_INSTALL_CLAUDE_CODE`, default `false`). An
  opted-in build pins it (`CLAUDE_CODE_VERSION`) and installs tmux. The
  published GHCR images never set it, because preinstalling Claude Code in
  hosted agent infrastructure needs Anthropic's Commercial Terms. Without the
  CLI, a `claude-code` phase fails before starting a session, with an error
  naming the build flag (`CLAUDE_CODE_NOT_INSTALLED`).
- **Backend:** `docker` only, in the same per-phase container. The CLI runs as `agent`
  in a detached tmux session with `--dangerously-skip-permissions`,
  `--disallowedTools AskUserQuestion`, `--setting-sources user` (a repo's
  `.claude/settings.json` is never loaded), and settings that pre-answer
  every first-run screen. The phase's agent context is written as Claude's
  user memory (`CLAUDE.md` in its config dir). The prompt is pasted with
  control characters removed, and never starts with `/`, `!` or `#`. A `Stop`
  hook marks the end of the turn. The harness
  drives it through `Sandbox.claudeCodePort()` (`docker exec -i`, with the cwd
  confined to the workspace).
- **Env:** the container env holds no GitHub token, provider key, gateway
  setting or Last Light variable (`sandboxEnvForClaudeCode`), and no Claude
  token either. The token (from the harness env named by
  `claudeCode.tokenEnv`) is the turn's model credential: `resolveModelCredentials`
  returns it as `CLAUDE_CODE_OAUTH_TOKEN`, and the exec that starts the tmux
  session receives it as a bare `-e NAME`, so it reaches the Claude process and
  nothing else. The host still pre-clones the repo with its minted token.
  Command phases never receive the Claude token.
- **Egress:** the Anthropic API host is the only addition; it is already on
  the base allowlist.
- **Events:** the session transcript is translated into agentic-pi's event
  records, so the shim, the dashboard and telemetry need no change. The raw,
  token-scrubbed transcript is kept at
  `$STATE_DIR/claude-code/<runId>/<phase>.jsonl` (`0600`).
- **Exits:** not ready, stalled, timeout, terminal exited, sign-in failed, and
  usage limit, each a distinct `stopReason`. Only Claude Code's
  `apiError: "usage_limit_reached"` flag is a usage limit; wording alone is
  not. A `usage_limit` result carries `retryAfter`, and the run is requeued
  with `not_before` ([State](10-state.md)); the durable engine parks one agent
  step at most `MAX_USAGE_LIMIT_RESUMES` (10) times, then returns the limit as
  the step's result. The next attempt resumes the session once, with
  `continue`.
- **Refusals:** a non-docker backend, a missing token, or a rendered prompt
  that names a `github_*` tool outside its quoted, untrusted blocks fails the
  phase before any session starts.
- **Notes:** in `buildAssets: repo` mode the host publishes the run's own
  notes dir (`ExecutorConfig.notesDir`, its `{{issueDir}}`) as one signed
  commit through the API. It reads only regular, singly-linked files (checked
  on the opened fd), with no `git` in the sandbox-written tree. A file it will
  not read fails the phase with `error_publish`, and nothing is published.
  The run's next agentic-pi phase fast-forwards its own checkout onto that
  commit, inside its own sandbox, with hooks and fsmonitor turned off.
- **Prompt facts:** a `claude-code` step's prompt is rendered with
  `skipAgentPublish: true` and `hostPublishesArtifacts` (true in `repo` mode),
  so build's architect / reviewer / re-reviewer prompts tell it not to publish
  its notes itself. The durable kernel asks `WorkflowServices.promptContext`
  for each agent step's own model (else the base config's); core's is
  `claudeCodePromptContext` on the run's frozen `externalizeArtifacts`.
- **State dir:** the raw transcript a resume needs is kept harness-side under
  `$STATE_DIR/claude-code/`, outside any sandbox mount; the resume replays it
  into the new sandbox's `CLAUDE_CONFIG_DIR` over `docker exec`.
- **Invariant: the token does not leave the phase.** After the session (on
  every exit path), every agent-user process is killed. The final answer and
  the whole workspace are then scanned for the token, its prefix and its
  base64 form, failing closed past the scan's caps. The note bytes are scanned
  again just before the publish. A hit is `error_secret_leak`: files are
  redacted from inside the sandbox, and nothing is published.

## Dependency services

A managed repo may declare services its phases run against — a test postgres, a
redis — in `.lastlight/lastlight.yml`, using GitHub Actions' vocabulary minus
expressions. The harness starts them **on the agent's behalf**; the sandbox gains
no new privilege (no docker socket, no root, no docker client).

```yaml
services:
  postgres:
    image: postgres:16-alpine    # must be literal — no ${{ }}
    env: { POSTGRES_PASSWORD: postgres }
    ports: ["5433:5432"]         # Actions form; honoured by a forwarder
    healthCmd: pg_isready
    runAsUser: 70                # uid the image expects: 70 alpine, 999 debian
    command: []                  # escape hatch (self-advertising services)
```

**Bounded by the operator**, `repoConfig.allowedImages` — registry-qualified and
**deny-all by default**, the inverse polarity of `allowedModels`
(see [Configuration](/spec/02-configuration)). Inert until images are listed.
Both the pattern and the requested image are parsed with docker's reference
grammar (`parseImageRef`): the first `/` component is a registry only when it has
a `.` or a `:` (port) or is `localhost`, the tag follows the last `:` of the last
path component, the digest follows `@`. They match on the normalised repository
(`docker.io/library/<name>` for a bare name); a reference that does not parse is
refused. A pattern with no tag or a `:*` tag admits any tag or digest of that
repository, a pinned tag admits that tag with no digest, a pinned digest admits
that digest.

### The model

`packages/shared/src/sandbox-services.ts` — `PortMapping`, `ServiceSpec`,
`ServiceSet`, `ImageAllowlist`. `ServiceSet` is an **aggregate** because the
binding invariant is set-level: services share the sandbox's network namespace,
so a phase has ONE flat port space and a collision is invisible to any per-item
validator. Both sides of a mapping are claimed — the service binds `target`, a
forwarder binds `listen`.

The set reaches an adapter as **intent only**, the same seam `EgressPolicy` uses
(`SandboxFactoryOpts.services`). Each backend owns its mechanism.

| | kubernetes | docker |
|---|---|---|
| Mechanism | native sidecar (`initContainers` + `restartPolicy: Always`) | sibling with `--network container:<sandbox>` |
| Reachable at | `localhost` | `localhost` |
| Readiness | `healthCmd` → `startupProbe` | harness polls `docker exec <svc> <healthCmd>` |
| Teardown | free — the pod is the boundary | **explicit** (see below) |

### Invariant: a service never receives the run's credentials

`buildPodManifest` maps over `initContainers` stamping the run's creds Secret
onto every entry. Services are therefore a **separate input**, appended after
that map — routing them through `initContainers` would hand a postgres the run's
`GITHUB_TOKEN` and the turn's model credential. Pinned by a test.

Placing them in `initContainers` rather than `containers` is load-bearing twice
over: a service never exits, so under `restartPolicy: Never` the pod would never
go terminal; and `terminalResult` reads `containerStatuses[0]`
(`src/sandbox/k8s/pod-status.ts`) for the agent's exit code, which a service in
that array would displace.

### Invariant: docker services are removed explicitly

A container joined with `--network container:` **keeps running** after
`docker rm -f` of the namespace owner, and `-f` bypasses the dependency check
that would refuse the removal. Two mechanisms, because one is not enough:
`DockerSandbox.destroy` removes services **first**, and `reapSandboxWorkspace`
sweeps any container still carrying `lastlight.taskId` — the backstop for a
harness that died between `provision()` and `dispose()`. The label is the only
handle that survives a restart; the in-memory container map does not.

### Ports

Port publishing cannot work inside a shared namespace: a mapping translates
*across* a namespace boundary, and here client and server are on the same side of
it. Docker rejects `-p` with a joined namespace outright; a k8s `containerPort` is
documentation only. A remapped port is served by a small forwarder process in the
namespace instead (`kubernetes.forwarderImage`, default `alpine/socat:latest` —
operator config, never subject to `allowedImages`). A service may declare at most
`MAX_SERVICE_PORTS` (8) mappings; a longer list is rejected like any other invalid
spec, since every remapped port is one more forwarder container.

**Reachability (docker, accepted risk).** A shared namespace prevents name and
port collisions between runs, not reachability: the sandbox's namespace has an
address on the shared sandbox network, so a service or forwarder bound to all
interfaces can be reached from other sandboxes on the same host. Services are off
by default (`allowedImages` is deny-all) and hold test data.

### Scope and failure

Services are **per phase**, matching the `withSandbox` bracket and Actions' own
per-job scoping. Backends: `docker` and `kubernetes` only; `gondolin`, `none` and
`smol` log once and still provision. Every failure path — image not allowlisted,
health timeout, unsupported backend — leaves the run exactly where it is today,
with the agent recording the same environmental `constraint:` note.

**Not covered:** testcontainers and anything else creating containers from test
code, which needs a socket in the sandbox (root on the host).

## Sandbox profiles

A **sandbox profile** (issue #179) is a named image a run's phases use in place
of the stock `lastlight-sandbox:latest`: the stock sandbox plus a team's
toolchain. The config, the precedence and the dispatch-time freeze are in
`02-configuration.md` → "Sandbox profiles"; this is the image side.

**Selection.** `sandboxImageFor(config, backend)` (`src/engine/executors/orchestrator.ts`)
picks the image the factory provisions: the browser-QA image wins (a QA phase
needs its browser), then `ExecutorConfig.sandboxProfile.image` on a
`PROFILE_CAPABLE_BACKENDS` backend (`docker`, `kubernetes`), else the backend's
default. The profile changes only the image: the same entrypoint, the same uid,
the same egress policy, the same mounts and caches.

**Building (docker).** `lastlight server update` / `server build`
(`packages/cli/src/sandbox-profiles-cli.ts`) run after the stock sandbox image
is in place:

- A `tools` / `apt` profile is built in two stages `FROM lastlight-sandbox:latest`.
  Stage 1 (`renderProfileInstallDockerfile`) installs the apt packages and the
  pinned tools with a pinned mise, system-wide under `/opt/mise` (made
  world-writable: each container starts from the image's copy, so nothing one
  run writes reaches another). Stage 2 (`renderProfileEnvDockerfile`) bakes
  `mise env --json` from stage 1, minus mise's own variables, as plain `ENV`.
  **Nothing invokes mise at run time** — a target repo's own `mise.toml` /
  `.tool-versions` would otherwise stop every shim on "config not trusted", or
  try to install under strict egress. The result is tagged
  `lastlight-sandbox-profile-<name>:latest` and labelled
  `dev.lastlight.profile-hash` = `profileBuildHash` (the profile, the stock
  image's ID, the mise version and the generator version), so an unchanged
  profile on an unchanged release is not rebuilt.
- An `image` profile is `docker pull`ed.
- Every profile image then passes `PROFILE_CONTRACT_SCRIPT` — a uid-10001
  `agent`, `/home/agent/workspace`, `/app/sandbox-entrypoint.sh`, and `git`,
  `agentic-pi`, `lastlight-facts` on `PATH` — or the step fails naming the
  profile and what is missing. `lastlight fork sandbox <name>` scaffolds an
  `image` profile `FROM ghcr.io/nearform/lastlight-sandbox:<deploy.version>`
  (plus a GHCR build workflow) so a custom image keeps that contract.

A profile failure does not abort the deploy: the release goes live and is
health-checked, then the command exits 1 naming the profile. A previously built
image of that profile stays in use. **Missing image at run time:** the docker
adapter checks a host-built profile tag exists before provisioning and fails
the phase with "Sandbox profile image … is not built on this host. Run
`lastlight server update` …" rather than letting `docker run` try (and fail)
to pull a name that exists in no registry.

**Kubernetes** uses `image` profiles only (the pod's image is the profile's);
the cluster's own pull policy and credentials apply.

## Resource usage

Every phase that runs in a **docker** or **kubernetes** sandbox records the
sandbox's CPU time and memory high-water mark on its `executions` row
(`cpu_seconds`, `peak_memory_bytes`, `memory_limit_bytes`). The source is the
sandbox's **own cgroup v2**, read from inside it: a container (and a k8s pod's
container) runs in a private cgroup namespace, so `/sys/fs/cgroup` is exactly
that sandbox — `cpu.stat` `usage_usec` (cumulative CPU of the harness and every
tool it spawned; exact, no sampling), `memory.peak` (kernel ≥ 5.19) and
`memory.max`. One shell snippet reads all three and prints one marker line
(`src/sandbox/resource-usage.ts`), so both backends share a reader and a parser:

- **docker** — `DockerSandbox.readUsage` runs the snippet via `docker exec`
  just before teardown; `docker rm -f` takes the cgroup with it.
- **kubernetes** — the server pod can see neither the sandbox's cgroup nor
  (without new RBAC) any metrics API, and metrics-server only has point-in-time
  samples of a pod that is deleted at dispose. So the pod's script prints the
  marker after the agent / command exits (a command runs as `$1` of a wrapper,
  keeping its own exit code), and `KubernetesSandbox` strips the line off the
  log stream it already follows — it never reaches the agent's event stream or
  a command's stdout. One pod per turn, so the readings fold: CPU adds, memory
  peak and limit take the max.

  **Only the stream's LAST line counts**, and only an exact match of the
  marker at the END of that line — output without a trailing newline shares the
  marker's line (`done{"type":…}`), and the part before it is released as
  output. The workload shares that stdout, so a marker followed by anything
  else was printed by the workload: it is released to the run untouched, never
  parsed. A closing marker with empty fields (cgroup v1, no reading) is still
  the script's own and is dropped, not released. That stops a workload swallowing its own output or
  casually forging a reading. It is not a security boundary — a process that
  outlives the workload and writes after the script's line can still replace
  it; only a channel outside the pod (the kubelet's stats) closes that, and the
  damage is a wrong metric, never execution. For the same reason a pod that
  dies before its script ends (OOM-kill, `activeDeadlineSeconds`) reports
  nothing: "not measured", which on k8s concentrates on the heaviest runs.
  Docker has neither limit — `docker exec` reads the still-live container.

The orchestrator reads `Sandbox.usage()` inside `withSandbox`, before
`dispose()`. A failed read is logged and leaves the fields absent — "not
measured", never zero, and never a failure of the phase that just finished.
A failed agent phase still records its usage — `runAgentIn` turns a sandbox
failure into a result, not a throw; only an infrastructure throw out of the
bracket goes unmeasured.
`gondolin` / `none` run in-process and have no cgroup of their own: no usage.

**A fan-out shares one sandbox.** On docker every branch is a `docker exec`
into ONE container, so its cgroup total belongs to no single branch. The
fan-out records it once, on its own `<phase>_sandbox` row
(`PhaseRef.sandbox`), and the branch rows carry none — an even split would
imply a precision the cgroup does not have. The read sits in a `finally`, so a
fan-out that throws after its branches ran still records what they burned.
The row is bookkeeping, not work: its `stop_reason` is `resource_usage`, which
every execution and outcome count leaves out (its CPU still sums — see
[State](/spec/10-state#executions)) and the dashboard's pipeline draws no card
for.

## Egress firewall

The same allowlist drives every backend. Defined in
`src/sandbox/egress-allowlist.ts` — `defaultAllowlist()` rather than a constant,
because the provider hosts are deployment-resolved:

| Group | Hosts (apex + all subdomains) |
|---|---|
| `GITHUB_HOSTS` | `github.com`, `githubusercontent.com` |
| `PROVIDER_HOSTS` | `anthropic.com`, `openai.com`, `openrouter.ai` — derived from the RESOLVED provider registry, so a `providers:` endpoint override moves the allowed host with it ([Configuration](/spec/02-configuration)) |
| `PACKAGE_REGISTRY_HOSTS` | `npmjs.org`, `yarnpkg.com`, `nodejs.org`, `pypi.org`, `pythonhosted.org`, `crates.io`, `static.rust-lang.org`, `golang.org`, `maven.org`, `repo.maven.apache.org`, `gradle.org`, `rubygems.org`, `alpinelinux.org`, `debian.org` |
| operator hosts | `sandbox.egress.allowHosts` from config.yaml, appended last ([Configuration](/spec/02-configuration)) |

### Operator-added hosts (`sandbox.egress.allowHosts`)

An operator widens the strict list with `sandbox.egress.allowHosts` in the
overlay `config.yaml` — a registry mirror or an internal artifact host:

```yaml
sandbox:
  egress:
    allowHosts:
      - npm.internal.example.com
      - .artifacts.example.com   # leading dot accepted; every entry matches apex + subdomains
```

`loadConfig()` validates the list and installs it once into
`egress-allowlist.ts` (`setOperatorAllowHosts`), the same way it installs the
resolved provider registry. `defaultAllowlist()` appends it after the
registries, de-duplicated, so the generated firewall config order stays
stable and every backend reads it through the one function.
`dockerSandboxAllowlist()` never drops an operator host, even one that is also
a gateway-only provider host. On docker no compose change is needed: the
nginx and coredns configs are written by `egress-init` and again at harness
boot, both through the same `loadConfig()`. The running sidecars only read them
at start, though, so apply an edit with `lastlight server update`, which
force-recreates them; a plain `restart agent` rewrites the files but leaves the
old list in force until the sidecars are recreated. The in-process backends
and kubernetes pick the list up on the harness restart.

Rules, all enforced at boot (an `Invalid config:` error, exit 78):

- each entry is a non-empty string and a bare, fully qualified hostname — no
  scheme, port or path;
- no `*` anywhere, so the allow-all sentinel cannot be configured (allow-all
  is per-step `unrestrictedEgress` only);
- no IP literals, `localhost` / `*.localhost`, or cloud-metadata names
  (`169.254.169.254`, `metadata.google.internal`), so the SSRF floor holds;
- operator-only: the per-repo `.lastlight/` layer has no `sandbox` key
  (`sanitizeRepoConfigLayer` drops it with a warning, even if an operator
  allow-lists it).

Every added host is somewhere the agent can send data; the list is an
explicit trust decision, not a convenience setting.

### MCP server hosts (`pi.mcp.servers`)

The host of every enabled HTTP MCP server in the operator's `pi:` block is
validated by `parseOperatorAllowHosts` at load (the same refusals, naming the
server's key). On `docker` / `smol` / `kubernetes`, where the MCP client runs in
the sandbox, it joins the allowlist the same way as an operator host: installed
once with `setPiMcpHosts`, appended by `defaultAllowlist()` after the operator
hosts and never dropped by `dockerSandboxAllowlist()`. Globally, not per
workflow, because docker's firewall is generated at boot. The URL must be
`https:` on port 443 there (the firewall tunnels TLS on 443 only). On `gondolin`
/ `none` nothing joins: pi's MCP client runs in the harness process, so the VM
never dials the server (`piMcpEgressHosts`, `src/config/pi-overlay.ts`). An
`oauth.authServerMetadataUrl` host never joins on any backend: only the harness
talks to the auth server. A **loopback** URL (`localhost`, `127.0.0.1`,
`[::1]`) is accepted only on the in-process backends — a server on the harness
host — and joins no allowlist; on the container backends it is refused, since
there it would be the sandbox's own localhost, shared with the repo's services
(`isLoopbackHost`, `lastlight-shared/pi-config`). Every other IP literal is
refused.

### gondolin enforcement

gondolin matches each hostname against the whole pattern, with `*` as the
only wildcard, so a bare `crates.io` would admit `crates.io` and block
`index.crates.io`. `gondolinHostPatterns()` (`egress-allowlist.ts`) therefore
passes every host twice, as `host` and `*.host` (IP literals once), which
gives the same apex + subdomain policy as docker and kubernetes;
`*.crates.io` does not admit `crates.io` itself or `evilcrates.io`. The VM's
HTTP interceptor returns 502 for any off-list request. Unrestricted egress
passes `["*"]`.

### docker enforcement — SNI peek

Two `internal: true` networks, one per egress mode, each with its own firewall
pair (`src/sandbox/sandbox-networks.ts` holds the address plan):

```
sandbox-strict  172.30.1.0/24   default phases
  coredns-strict       172.30.1.10   allowlist hosts → nginx-strict IP; everything else NXDOMAIN
  nginx-egress-strict  172.30.1.20   ssl_preread SNI; tunnel allowlist hosts to upstream
  otel-collector       172.30.1.30
  model-gateway        172.30.1.40

sandbox-open    172.30.2.0/24   unrestrictedEgress phases
  coredns-open         172.30.2.11   any host → nginx-open IP; SSRF hard-denies NXDOMAIN
  nginx-egress-open    172.30.2.21   tunnel any SNI that resolves to a public address
  otel-collector       172.30.2.30
  model-gateway        172.30.2.40
```

A sandbox joins exactly one network, picked by its phase's egress mode (the same
setting that picks its `--dns`), and is told the collector's and the gateway's
address on that network. The open firewall is not on the strict network, so a
strict sandbox cannot reach it even by dialing its IP: the network, not only the
DNS answer, keeps a strict sandbox on the allowlist. The collector and the
gateway are the only services on both. `LASTLIGHT_SANDBOX_NETWORK_STRICT` /
`LASTLIGHT_SANDBOX_NETWORK_OPEN` override the network names (`default` = docker's
default bridge, for a harness outside compose); the old single
`LASTLIGHT_SANDBOX_NETWORK` still sets the strict one, with a deprecation warning.

The sandbox is given a coredns IP as its DNS resolver and *no proxy env*.
It dials real hostnames; the spoofed DNS routes them to nginx; nginx
peeks the TLS ClientHello SNI and tunnels to the real upstream via the
`proxy-egress` network. This works for every SDK regardless of whether
it honours `HTTP_PROXY` — the OpenAI and Anthropic SDKs don't, and
that's why the earlier tinyproxy approach failed.

The open firewall resolves the client's SNI itself, so coredns-open's answer is
not what it connects to. Its config therefore loads an njs preread guard
(`egress-open-guard.js`, written beside `nginx-open.conf`): it parses the SNI out
of the ClientHello (nginx runs njs before `ssl_preread`), resolves it over
DNS-over-HTTPS (`sandbox.egress.openResolverUrl` / `LASTLIGHT_EGRESS_DOH_URL`,
default `https://cloudflare-dns.com/dns-query`, a JSON-API resolver; nginx's own
`ngx.fetch` reaches it over `proxy-egress`, so the guard never sees that
connection), refuses the
connection when there is no answer or ANY answer is in a reserved range
(`src/sandbox/reserved-ranges.ts`: private, loopback, link-local, CGNAT,
benchmarking, multicast, reserved), refuses an IP-literal SNI in one, and
otherwise connects to the IP it checked — nginx never resolves the name again, so
there is no rebinding window. Public DNS cannot see internal names (VPC private
zones, compose service names), so those never resolve there either. A refused
connection is reset and logged (`egress-open: refused <name> -> [<ips>]`).

Every sandbox of one egress mode shares that mode's firewall, so each caps what
one sandbox address can hold: `limit_conn` keyed on `$binary_remote_addr`
(`FIREWALL_CONNECTIONS_PER_CLIENT`, 128 concurrent connections) and a 5 s
`preread_timeout` for the ClientHello, with the worker sized well above that
cap (`worker_processes auto`, 4096 connections each, `worker_rlimit_nofile
16384`). The shared OTel collector likewise bounds each request (8 MiB HTTP body
or gRPC message, 16 gRPC streams per connection), refuses data through a
`memory_limiter` processor (first in every pipeline, 384 MiB) and runs under a
compose `mem_limit` of 512m.

Configs are generated by `src/sandbox/egress-firewall-config.ts` at
harness boot. Every sidecar a sandbox can reach (the four firewall containers,
the collector and the model gateway) mounts only `agent-data`'s `proxy/`
directory, read-only (a compose `volume.subpath`), never the state DB,
sessions, clones or credential store beside it.

### Model gateway — keys stay out of the sandbox

```
model-gateway        172.30.1.40 / 172.30.2.40   :80 on each, key-injecting nginx for `sandboxGateway` providers
```

On docker every provider whose key is set (built-in or custom) is reached
through this sidecar instead of directly, unless the operator opts out
([Configuration](/spec/02-configuration): `sandbox.modelGateway`,
`sandboxGateway`). The sandbox holds only its phase's gateway token and a base
URL `http://<gateway IP on its network>/<prefix>` (`172.30.1.40` strict,
`172.30.2.40` open).

**Per-phase grants.** The gateway sits on both sandbox networks, so every
sandbox on the host can reach it; reachability is not authority. `prepareRun`
mints one token per phase (`grantGatewayAccess`: `llgw_` + 64 random hex
digits, registered for redaction) and records its grant as
`$STATE_DIR/proxy/gateway/gateway-tokens/<sha256(token)>`, mode 0644 in a 0755
directory, holding only an expiry (24 h) and the granted scopes. A turn that
resolves a gated provider's model adds that provider's prefix
(`resolveModelCredentials`). An open web-search step gets a SECOND grant
holding only `web-search`, because its token goes into the container env,
which every process in the container can read; the provider scopes stay on
the phase grant, which reaches a turn only through its credential channel.
The phase's end deletes both grants (`endPhase`, beside the GitHub token's
revocation), and harness boot deletes every grant left by an earlier process.
Every forwarding location first sets `$gw_scope` and answers 403 unless
`$gw_allowed` is `1`: an njs check (`model-gateway.js`, written beside the
config) takes a token shaped `llgw_<64 hex>` from `Authorization: Bearer`,
`x-api-key` or `X-Subscription-Token`, reads the grant file named by its
hash, and passes only an unexpired grant holding the location's scope. So one
phase's sandbox cannot spend another provider's key, or another tenant's
grant, by dialing the shared gateway, and a sandbox that only knows the
address gets nothing. Then the gateway overwrites `Authorization` /
`x-api-key` with the real key, sets a custom provider's literal headers, and
forwards the model-call paths over verified TLS on `proxy-egress` (everything
else gets a 404).

**Per-network listeners.** One server block per sandbox network address. Both
carry the model-call routes; only the open one carries the web-search routes
(see [Web search](#web-search--opt-in-per-step)), so a strict sandbox has no
route to an API that fetches arbitrary URLs whatever its grant says.

**Limits.** `worker_processes auto`, `worker_connections 4096`,
`worker_rlimit_nofile 16384`; each client address may hold at most 64
connections (`limit_conn`, 429 past it), and slow clients are cut off by
`client_header_timeout 15s` / `client_body_timeout 60s` /
`keepalive_timeout 30s`, so one sandbox can't hold every connection the
gateway has. For a built-in, each request family (`anthropic-messages`,
`openai-completions`, `openai-responses`) goes to the upstream pi's own model
catalogue gives it, since pi points every model of the provider at the one
gateway URL; the catalogue is loaded at boot only when a built-in is gated. It streams (`proxy_buffering off`), accepts 64 MB request bodies and waits
up to 600 s for a response.

Its config (`src/sandbox/model-gateway.ts`) holds the key: mode 0600 in
`$STATE_DIR/proxy/`, written at harness boot and by `egress-init` on the docker
backend only; with no gateway provider it is a key-free stub answering 404
(the compose service always runs), and on other backends it is removed. The compose service
mounts only `agent-data`'s `proxy/` directory, read-only, and like the firewalls
it is not on `internal`. It listens only on its two sandbox-network addresses,
not on `proxy-egress`. Sandboxes never mount the data volume beyond their own
workspace, so the agent can neither read the key nor rewrite a config a sidecar
loads.

nginx reads the config, and so the key, only when it starts. After rotating a
gateway provider's key, recreate the agent with `lastlight server start agent`
(it rewrites the config from its environment, which a plain restart doesn't
refresh), then `docker compose restart model-gateway`; until then the gateway
sends the old key.
A gateway provider's `baseUrl` must be `https://` and may not carry a query string, fragment or
`user:password`: the gateway forwards origin and path only, so boot fails rather
than dropping them silently.

Sandboxes take their addresses from each network's `ip_range` (`.128/25`), so
none can be given a sidecar's static address (`.10`–`.40`). When a network's IPAM
settings change, compose recreates it: it stops the services on the network,
then removes it, which fails while a sandbox is still attached. `lastlight server update` checks this first: when the network's IPAM
settings differ from the compose file and a container compose doesn't manage is
attached, it exits non-zero before pulling images or stopping anything, and
names the containers. It checks again immediately before `compose up`, since a
run can spawn a sandbox while images are pulled or built; `lastlight server
start` runs the same check. Let those runs finish (or `docker stop` them) and
run the command again; it then recreates the network once.

**The strict/open split.** Releases before it had one `sandbox-egress` network
(`172.30.0.0/24`). The new subnets don't overlap it, so compose creates the two
networks beside it and moves the sidecars onto them on `up`; compose never removes
a network the file no longer declares. `server update` therefore refuses (before
stopping anything) while a sandbox is still attached to `sandbox-egress` — moving
the sidecars would cut it off mid-run — and removes that network after `up`
(warning with the `docker network rm` command if it can't).

Recreating the network detaches the sidecars, and compose reattaches the
existing containers **without** their `ipv4_address` pin, so docker gives them
dynamic addresses from the new `ip_range`. Sandboxes keep dialing
`--dns 172.30.1.10`, every lookup hangs, and each model call ends in "Request
timed out" while `/health` stays green. v0.41.0 shipped exactly this to both
production hosts for two days. So `server update` force-*recreates* the five
sidecars and the model gateway (`up -d --no-deps --force-recreate`, never
`restart`, which keeps the drifted address) and then checks that each is on its compose `ipv4_address` on
every sandbox network it is pinned on, exiting non-zero and naming the sidecar
and network when one isn't. `server start` runs the
same check. By hand: `docker compose up -d --no-deps --force-recreate
coredns-strict coredns-open nginx-egress-strict nginx-egress-open otel-collector
model-gateway`.

The strict allowlist the docker firewalls render is `dockerSandboxAllowlist()`:
the default allowlist minus every host that only gateway providers use. An entry
that still covers that host (an apex like `deepseek.com` covers
`api.deepseek.com`) keeps it reachable, and boot logs a warning naming both
(`gatewayHostsStillAllowed()`); the sandbox then still holds only its gateway
token. The claude-code runtime's `anthropic.com` is kept whenever that
runtime's token is set (`setClaudeCodeHosts`), since it calls the API directly.
The open pair is unchanged: an `unrestrictedEgress` step can still
reach the host, without a key.

### Strict vs open

`unrestrictedEgress: true` on an agent step puts its sandbox on `sandbox-open`,
behind the `open` pair (`coredns-open` + `nginx-egress-open`). The step can reach hosts not
on the allowlist — useful for explore-style phases that need to read
arbitrary docs sites or hit a web-search API.

### SSRF floor

Even in open mode, no reserved address is reachable:

- `coredns-open` returns NXDOMAIN for the cloud-metadata names
  (`169.254.169.254`, `metadata.google.internal`).
- `nginx-egress-open` resolves every SNI itself over DNS-over-HTTPS and refuses
  any destination in a reserved range (above), so a public name pointing at a
  private IP, or an IP-literal SNI, gets a reset. This is the floor a
  misconfigured workflow cannot drop below.

### Honest caveat

TLS is not terminated, so the firewalls see the SNI, not the HTTP `Host`; an
open-mode client may send any SNI and any request inside the tunnel, but the
tunnel only ever reaches a public address on :443. The DNS-over-HTTPS lookup
adds one HTTPS round trip per open-mode connection, and it is a privacy trade:
every hostname an open-mode sandbox connects to is also sent to the configured
resolver (Cloudflare by default). An operator who would rather not share that
points `sandbox.egress.openResolverUrl` at a resolver they control. The URL is
validated at load (https, no credentials, query or fragment, a public address
if it is an IP literal, not `localhost` or a metadata name); `loadConfig`
installs it, so the harness and compose's `egress-init` render the same guard. In strict mode an operator's
`sandbox.egress.allowHosts` entry is tunnelled to whatever it resolves to through
docker's DNS (that is the point of listing an internal mirror). The
`nginx-egress-*` containers are not attached to any network reachable from the
harness process or the admin dashboard.

## Permissions and tokens

```ts
// src/engine/github/profiles.ts:93
export type GitAccessProfile = "read" | "issues-write" | "review-write" | "repo-write";

// :130–155
export const GITHUB_PERMISSION_PROFILES = {
  read:           { contents: "read",  issues: "read",  pull_requests: "read",  metadata: "read" },
  "issues-write": { contents: "read",  issues: "write", pull_requests: "write", metadata: "read" },
  "review-write": { contents: "read",  issues: "write", pull_requests: "write", metadata: "read" },
  "repo-write":   { contents: "write", issues: "write", pull_requests: "write", workflows: "write", metadata: "read" },
};
```

`issues-write` and `review-write` carry the **same token scopes**. Commenting
or labelling on a pull request requires `pull_requests: write` — GitHub
resolves `POST /repos/:owner/:repo/issues/:n/comments` against the *target's*
type (an issue checks `issues`, a PR checks `pull_requests`), and `write` is
the coarsest grain it offers. Without it a `pr-comment` / `verify` / `qa-test`
/ `demo` run 403s with "Resource not accessible by integration" the moment it
tries to post (issue #239). The two profiles stay distinct in the **tool set**
agentic-pi registers: only `review-write`+ gets `github_create_pull_request`.
**No profile registers a review-submitting tool**: the harness's
`post-review` is the only thing that posts a formal review, after the floors
and downgrades that decide whether an APPROVE may stand. `pr-review`'s own
agent and bash steps run `read` (its `policy.gitAccess` stays `review-write`,
the scope of the run; `review-write` remains a valid name for overlays). As a
second line, the run records the bot's reviews when it starts
(`review-guard:baseline`) and, before `post-review` plans or after a failed
review phase, `post-review:guard` dismisses any bot review submitted since
(`handlers/review-guard.ts`), logs it as an error and fails the run without
posting. A review another run posted is left alone: every review the harness
posts is recorded in the state DB (`handlers/review-record.ts`, `activity_log`
rows `review.intent` before the POST and `review.post` with the review id
after), and the guard dismisses only reviews in neither. It lists the reviews
before it reads the record, so a review another run has posted but not yet
recorded is always covered by that run's open intent (same PR and head SHA, a
run still in flight); the guard then throws `ReviewGuardPendingError` and its
step retry reads again, rather than accepting it unrecorded. More unrecorded
reviews on a commit than open intents there, and none on it is accepted.

**The harness knows its own reviews by a nonce.** Each POST attempt writes
its intent with a fresh random nonce, and the posted body ends with
`<!-- lastlight-review-intent: <nonce> -->` (`engine/github/review-intent-marker.ts`).
The nonce lives only in the state DB until the review carrying it is posted.
`publishReviewPost` records a review id as posted only when GitHub returned
it to the run's own POST, or when the review on the head carries one of the
run's own nonces (a retry after a crash finding the review it posted); any
other bot review on the head is neither recorded nor taken as the run's post,
so the run posts its own. The plan step likewise counts only a recorded review
on the head as an earlier one of ours. The `pull_request_review.submitted`
check (`handlers/own-review-check.ts`) waits on an unrecorded review only while
another live run's open intent covers its commit AND its body ends with that
intent's nonce, reading again up to 12 times 5 s apart; after that, or when no
such intent covers it, it is dismissed like any review the harness did not post.

**Which profile a workflow gets is the workflow's own metadata** — its
definition's `policy.gitAccess`, read through the catalog by
`target-policy.ts` and turned into the run's `GitSandboxAccess` by
`src/workflows/durable/git-access.ts`; a name with no definition defaults to
`read`. It was a `switch` over literal names until issue #368, so a workflow
core did not know by name was stuck at `read` — it could not submit a review or
push. See [Workflow Engine → Policy](/spec/06-workflow-engine#policy).
Because this field decides what the minted token *can do* rather than only
adding restrictions, a workflow declaring `repo-write` mints itself a push
token; workflows come from core or the operator's overlay (never a managed
repo's `.lastlight/`), so that is a code-reviewed or operator choice.

Per phase:

1. `refreshGitAuth()` (`git-auth.ts`) mints a GitHub App installation
   token downscoped to the profile's permissions. Optionally scoped to
   a specific repository allowlist. **Whether to mint at all is decided from
   boot config** (`getRuntimeConfig().githubApp`, via `resolveGithubApp`), never
   from live `process.env` — see the invariant below.
2. The token (not the PEM) is forwarded into the sandbox via
   `GIT_TOKEN` and `GITHUB_TOKEN` env vars. Git operations authenticate
   with it through a **github.com-scoped `http.extraheader`** (Basic
   `x-access-token:<token>`) injected via `GIT_CONFIG_*` env in
   `agentGitIdentityEnv` (`sandbox/sandbox.ts`) — never a token in a clone
   URL, never a credentials file on disk. The header resolves via
   `git config --get-urlmatch` and is scoped to github.com only, so the
   token is never sent to package registries or other egress. The token can
   carry any character GitHub returns (`.`/`/`/`+`/`=`); it rides base64
   inside the header, so no charset guard is needed. See
   `sandbox/git-http-auth.ts`.
3. The App's own credentials (`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`,
   the PEM) never reach a run, on any backend: an agent holding them could
   mint a token wider than its profile.

The triage profile literally cannot push code, even if a prompt-
injected attacker convinced the agent to try.

### Invariant: the published commit is built by GitHub, not by git

A commit object built inside the sandbox is unsigned, and the installation token
above cannot change that — the token authenticates the *push*, whereas a
signature is a property of the *commit object*. On a repo carrying GitHub's
`required_signatures` rule, one unsigned commit anywhere in the branch blocks
the pull request permanently and no later run can clear it (issue #268).

So every code-writing prompt publishes through **`github_publish`**
(`packages/agentic-pi/src/extensions/github/tools.ts`), registered only for the
`repo-write` profile — it is in `REPO_WRITE_TOOLS`, so `read` / `issues-write` /
`review-write` never see the tool at all. It diffs the working tree against the
branch's current remote tip and hands the change set to GraphQL
`createCommitOnBranch`, which builds and signs the commit server-side. The
committer is expected to be the App's `[bot]` identity under an installation
token — **unverified**: the probes behind this used a user PAT and got
`GitHub <noreply@github.com>`, so it stands until a real workflow phase is
checked end to end (`docs/plans/signed-commit-publish/00-findings.md` §5). No
signing key is held anywhere. Four consequences:

- **Local `git commit`s stay legitimate.** The tool publishes the *working
  tree*, so anything the agent committed locally is folded into the one signed
  commit rather than pushed as its own — which is what lets `dependabot-ci-fix`
  complete a base merge with `git add -A && git commit --no-edit` and still
  publish a signed result. Afterwards the tool fetches the published commit
  and moves the local branch and index onto it (what `git reset --mixed`
  does), so the checkout a later phase inherits matches the branch.
- **Its git never reads the checkout's git config.** Under the in-process
  backends the tool's git runs in the harness process while the agent can
  write `.git/`, whose config can name filter drivers, `uploadpack`,
  `include.path` or `insteadOf` under names no `-c` flag can reset. So every
  command runs against a shadow git directory in a private temp dir
  (`host-repo.ts`): the tool writes its config (format keys and an `origin`
  only when the checkout's is a GitHub URL, normalised to https, or a plain
  local path), its `HEAD` is the checkout's commit, the checkout's objects are
  a read-only alternate and the checkout is the work tree. The checkout's
  `HEAD`, refs, config, `info/exclude` and `shallow` are read as plain files
  (no-follow, non-blocking, regular, capped); the sync writes it only by
  `index-pack` into `objects/pack` and by renaming a new branch ref and index
  into place. A `.git` that is not a plain directory, `commondir`, alternates,
  a reftable store or a symlink under `refs/` / `objects/` is refused.
- **The change set is scopeable.** `include` restricts the publish to a
  pathspec list — additions *and* deletions — and `exclude` subtracts pathspecs
  from whatever `include` left, so the two compose. The build family's artifact
  steps pass `include: [".lastlight"]`, so a phase's install or test run cannot
  sweep the rest of the checkout onto the branch.
- **It fails loudly rather than degrading.** A tip that moved is rejected, not
  merged over, at both ends: `expectedHeadOid` is non-null, so GitHub rejects a
  tip that moves after we read it (a `STALE_DATA` rejection is named as such,
  because GitHub's own REST-read/GraphQL-write lag can produce one with nobody
  racing), and the tool itself refuses a tip that had already moved *before* the
  read — `expectedHeadOid` accepts that one, and since the change set is the
  working tree measured against the tip, publishing it would record everything
  the other party added as a deletion. The check is `git merge-base
  --is-ancestor <tip> HEAD` against the sandbox checkout, and the refusal names
  a recovery per cause: `git reset --mixed` when the tip is a commit an earlier
  publish landed (the local sync having failed), and commit-then-merge when
  somebody else pushed — a bare `git merge` is not offered, because it aborts on
  the uncommitted changes this refusal always fires with. A change needing a file mode the
  API cannot express — a new executable file, a symlink, a submodule pointer, or
  a mode change on an existing file — is refused *before* anything remote is
  written, naming the files and, for a new script, the way out the agent can
  take itself (leave it non-executable, run it through its interpreter); a
  content-only edit to a file that is *already* executable is fine, because
  GitHub patches the base tree and keeps that entry's mode (measured in
  `docs/plans/signed-commit-publish/00-findings.md`). And the mutation's returned
  signature is asserted on every publish — `wasSignedByGitHub`, `isValid`, and
  the `signature: null` GraphQL returns for an unsigned commit. There is
  deliberately **no** fallback to `git push`: a fallback would publish exactly
  the unsigned commit the mechanism exists to prevent.
- **The branch need not exist yet.** It is created after every refusal check has
  run, so the build family never has to push a branch into existence first — at
  the newest commit the sandbox checkout and `base_branch` share (default: the
  repo's default branch), which is that branch's tip in the ordinary case and an
  older shared commit when the base branch moved on mid-run. Creating it at the
  *current* tip instead would leave the new branch ahead of the checkout, and
  the local `reset --mixed` above would then leave the workspace looking as
  though the base branch's newer files had been deleted.

The `http.extraheader` path above is unaffected and stays: `clone` / `fetch` /
`merge` still need the token, and the local scratch commits still need the
`GIT_AUTHOR_*` / `GIT_COMMITTER_*` identity.

### Invariant: an in-process run mutates no globals

The container backends hand each run its own env, so they were always isolated.
The **in-process** backends (`gondolin` / `none`) are the sharp edge: the agent
runs *in the harness process*, and up to `concurrency.maxWorkflows` runs are live
in that one `process.env` at once. So `InProcessSandbox.runAgent` treats
`process.env` as **read-only** and passes everything per-run as an explicit
`agenticRun()` argument:

| Per-run value | Channel |
|---|---|
| The agent's `github_*` token | agentic-pi `githubAuthEnv` (`githubAuthEnvFrom(ctx.env)`) — **replaces** `process.env` inside agentic-pi, so an empty value means "no credential", not "fall back to the ambient env" |
| Git push/clone auth | `http.extraheader` via `GIT_CONFIG_*` in `agentGitIdentityEnv` (per-child env / the gondolin VM env) |
| The pre-clone | `PrePopulateSpec.token` (explicit argument) |
| Model credentials (OAuth store) | `authFile` (explicit argument) |
| Whether to mint at all | boot config (`getRuntimeConfig().githubApp`) |

The distinction that matters: a **credential scoped to one run** must be an
argument, whereas **process-wide configuration** — provider API keys, web-search
keys, OTEL settings — is ambient by nature. `prepareRun` copies web-search keys
and OTEL settings verbatim *out of* `process.env` (see `getOtelEnvForSandbox`)
for the container backends to inject, and a container turn gets its model
credential through `resolveModelCredentials` (see [LLM provider
routing](#llm-provider-routing)); agentic-pi and pi-ai read the same ambient env
directly on the in-process path. There is deliberately **no** write-back: the adapter used to splice that env
in and restore it afterwards, which was a no-op on the values (they were already
identical) with a race attached, and it made the env look per-run scoped when it
could not be. Deleting it removes the trap rather than narrowing it.

This is issue #215. The executor used to splice each run's token — plus
`GITHUB_APP_* = ""` — into the shared env for the duration of the agent turn,
which broke two ways: agentic-pi reads the env *late* (after `ModelRuntime.create()`
+ a `models.json` refresh), so a run starting inside that window captured a
sibling run's token — wrong repo, and read-only if that run's profile was narrower,
making every `github_*` write 403 with "Resource not accessible by integration"
while `git push` kept working; and interleaved restores permanently poisoned the
harness env (run B saved what run A had spliced, so B's restore reinstated A's),
leaving `GITHUB_APP_ID` falsy for good — after which the mint was **skipped
entirely** and a stale token forwarded to every subsequent run. Regression tests:
`tests/engine/agent-executor.concurrent-github-creds.test.ts` (overlapping runs
keep their own credential; `process.env` comes back byte-identical).

## Agent-side tools

### Built-in github tools

The standalone `mcp-github-app` MCP server has been **removed** in the
agentic-pi migration. The agent now uses agentic-pi's built-in
`github_*` tools, gated by the `profile` option passed to `agenticRun()`.
Their credential comes from `githubAuthEnv` (the harness's minted, downscoped
token — see the invariant above); on the gondolin backend agentic-pi also
auto-injects that same token into the VM as `GITHUB_TOKEN` / `GH_TOKEN` for the
agent's own `bash`.

### Web search — opt-in per step

Three providers, auto-detected (Tavily > Exa > Brave). Keys are
forwarded into the sandbox *only when* the agent step sets
`webSearch: true` (`prepareRun` in `agent-executor.ts`). A phase that
doesn't opt in gets neither keys nor placeholders.

**Through the model gateway.** When the gateway is on — the docker backend
with at least one gateway provider, the default — the search keys go through it
too (`webSearchGatewayEnv` / `WEB_SEARCH_GATEWAY_APIS` in
`src/sandbox/model-gateway.ts`), for an **open-egress** step only. Tavily
`extract` and Exa `contents` fetch any URL from the provider's side, so the
search routes exist only on the gateway's open-network listener: a strict
step's sandbox gets no search env and has no route to them. For each key the
deployment has, an open step's sandbox gets its phase's search token (a grant
of its own holding only the `web-search` scope, never a model provider's)
under the key's env var and a base URL on
the gateway's open address under the provider's base-URL var, which agentic-pi
reads:

| Provider | Key var | Base-URL var (sandbox value) | Gateway forwards | Header the gateway sets |
| --- | --- | --- | --- | --- |
| Tavily | `TAVILY_API_KEY` | `TAVILY_API_BASE_URL` (`http://<gw>/web-search/tavily`) | `search`, `extract` → `https://api.tavily.com/…` | `Authorization: Bearer <key>` |
| Brave | `BRAVE_SEARCH_API_KEY` | `BRAVE_SEARCH_API_BASE_URL` (`http://<gw>/web-search/brave`) | `web/search` → `https://api.search.brave.com/res/v1/web/search` | `X-Subscription-Token` |
| Exa | `EXA_API_KEY` | `EXA_API_BASE_URL` (`http://<gw>/web-search/exa`) | `search`, `contents` → `https://api.exa.ai/…` | `x-api-key` |

The gateway clears all three credential headers on every search request and
sets only the API's own; agentic-pi sends Tavily's key in the header, never
in the JSON body, so nothing else carries it. The gateway config renders a
search API only when its key is set, and search keys alone never start the
gateway. The search hosts are not on the strict allowlist in either case
(the built-in search steps run `unrestrictedEgress`).

**Without the gateway** (any other backend, or docker with the gateway opted
out) the real keys go into the sandbox env, readable by every process in it,
and the executor logs a warning once per process on a container backend.

### Other built-ins

agentic-pi's standard kit: `bash`, `read`, `edit`, `write`, plus the
gated `web_search` and `github_*` families.

## LLM provider routing

A container turn holds exactly one model credential: the one its own model
needs (see the invariant below). agentic-pi picks the provider from the model
string:

- `anthropic/...` → Anthropic Messages API
- `openai/...` → OpenAI Chat Completions
- `openrouter/<vendor>/<model>` → OpenRouter passthrough

Per-phase model and variant overrides resolve through
`config.models[phaseName]` and `config.variants[phaseName]` — see
[Configuration §models](/spec/02-configuration).

### Invariant: a model credential reaches only the turn that uses it

Provider keys are **never** in a container sandbox's own env. That env is fixed
when the container starts and inherited by every process in it — the model's
shell, the repo's tests and install scripts, every bash step — so a key placed there is readable by all of them, whatever model the
phase runs.

Instead each agent **turn** resolves the credential for its own model
(`resolveModelCredentials` in `agent-executor.ts`, reached through
`SandboxRunContext.credentialsFor`) and the adapter attaches it to that one
`agentic-pi` process as `RunAgentOpts.credentialEnv`:

| Model | `credentialEnv` |
|---|---|
| API-key provider | that provider's `envKey`, from the **resolved** registry (custom providers included) |
| Gateway provider on docker (built-in or custom; the default for every keyed provider) | only the `envKey` set to the phase's gateway token, granted that provider — never a real key or an OAuth token |
| OAuth-backed model | its `sandboxEnvVar` token, refreshed first (see below) |
| any model on `gondolin` / `none` | nothing — the model call runs host-side |

A `sandboxSession` resolves **per turn**, so a fan-out lane on another model gets
that model's credential and not the session's. Commands get none.

The channel keeps the value off every argv: docker passes a bare `docker exec -e
NAME` with the value in the docker CLI's own env (`credentialSpawnEnv`), smol adds
it to the exec's `--secret-env` set, and kubernetes writes it into the turn's pod
creds Secret. The agent process and its children still hold the key for the
turn's duration; the [model gateway](#model-gateway--keys-stay-out-of-the-sandbox)
is what removes it entirely.

### Invariant: a known credential is never written down

`src/security/secret-redaction.ts` holds the **values** of every credential the
harness knows: each provider `envKey`, OAuth `sandboxEnvVar` and web-search key
present at config load, plus each OAuth token and GitHub token as it is resolved
or minted. Key-based redaction cannot catch a credential in free text — an agent
running `env`, a provider error echoing a header, a command's stderr tail — so
every writer masks values instead (`[REDACTED]`):

- **the operational log** — the logger's output stream (`redactingStream`), on
  the finished line, so `msg`, fields and `err` stacks are all covered;
- **the agent event stream** — each event is masked before the accumulator (the
  run's output, which may be posted to GitHub), the transcript jsonl, the span
  tree and the flat `pi.*` events read it;
- **a failed turn's error** and the error exported to telemetry;
- **command output** — stdout and stderr, before the transcript, the result and
  any downstream phase see them.

Values shorter than 12 characters are not registered (they would corrupt
ordinary text). Long-lived credentials (provider keys, env OAuth tokens) are
pinned and never evicted. Per-run values (minted GitHub tokens, refreshed OAuth
tokens) are evicted by AGE, 24 hours after their last registration — longer than
either kind of token lives — so a still-valid token is never dropped however many
runs follow; a 4096-entry cap is only a memory backstop.

A provider's `envKey` must be a portable env var name (`[A-Za-z_][A-Za-z0-9_]*`):
the credential travels by NAME on every container channel, so
`resolveProviderRegistry` refuses any other `envKey` at config load.

### Subscription (OAuth) providers — reach depends on the backend

Three providers authenticate by subscription login rather than a static key:
`anthropic` (Claude Pro/Max), `github-copilot`, and `openai-codex` (ChatGPT
Plus/Pro). They are registered in `OAUTH_PROVIDERS`
(`packages/shared/src/providers.ts`, separate from the API-key `PROVIDERS`),
and `lastlight oauth login` writes the credential store at
`$STATE_DIR/auth.json`. Where a token can reach the model call depends on
**where that call happens**:

| Backend | Model call runs | How the OAuth credential arrives |
|---|---|---|
| `gondolin`, `none` | Host-side, in the harness process | The orchestrator passes agentic-pi `authFile` = the credential store, and pi's `AuthStorage` resolves **every** OAuth provider from it, Codex included. Nothing is injected. |
| `docker`, `smol`, `kubernetes` | In-guest | The host path is unreadable there, so the turn's `credentialEnv` carries the provider's `sandboxEnvVar` (`ANTHROPIC_OAUTH_TOKEN` / `COPILOT_GITHUB_TOKEN`), refreshed first. An explicit token in the harness env wins over the stored login. |

**Invariant: an OAuth provider with `sandboxEnvVar: null` is unusable on the
container backends only.** Codex is the one such provider — its chatgpt.com
backend has no in-guest env route — so a Codex model on `docker`/`smol` cannot
authenticate, and the executor logs a warning pointing at a host-side backend
rather than letting the run 401 mid-phase. It is **not** chat-only: on the
in-process `gondolin` / `none` backends (local development) it runs sandboxed
phases like any other provider.
`OAUTH_ONLY_PROVIDERS` (Codex, Copilot) additionally have no API-key fallback,
so a missing login is warned about rather than silently degrading.

## Container entrypoint (docker)

`deploy/sandbox-entrypoint.sh`, executed as root before privilege drop:

1. **Fix workspace ownership** — `chown -R agent:agent "$WORKSPACE"` (which
   changes links themselves, never their targets).
2. **Signal readiness** — `rm -rf -- "$WORKSPACE/.ready"`, then the `agent`
   user creates it with noclobber (`gosu agent sh -c 'set -C; : > "$1"'`). The
   workspace is agent-writable and reused, so whatever an earlier phase left at
   `.ready` is removed unfollowed and root never opens a path inside it. The
   harness waits up to 15 s for this file before sending the first command.
3. **Drop privileges** — `exec gosu agent "$@"`.

The entrypoint writes no `AGENTS.md` and the image bakes no agent context: the
harness hands it to agentic-pi on stdin (see "Agent context").

The entrypoint no longer configures git identity or credentials: the bot
identity (`GIT_AUTHOR_*`/`GIT_COMMITTER_*`) and the github.com-scoped
`http.extraheader` auth both arrive as `GIT_CONFIG_*` env from
`agentGitIdentityEnv`, which reaches every `docker exec` — so there is no
`credential.helper store`, no on-disk credentials file, and no
`--system` git config. (`LASTLIGHT_GIT_CREDENTIALS` is now inert.)

## Lifecycle

1. **Pre-population** — if `prePopulateBranch` is set, the harness
   clones the repo into the worktree *before* starting the sandbox.
   The agent enters a workspace already checked out to the right
   branch, saving a `clone_repo` MCP call. The host clone uses a plain
   URL authenticated by a one-shot `-c http.extraheader` flag (nothing
   persisted), and `origin` is normalized to the credential-free URL on
   every path. Pre-clone errors are scrubbed (token **and** its base64)
   before logging (`sandbox/index.ts`).

   **Host-side git.** Every git command the harness runs on a workspace goes
   through `hostGit` / `hostGitAsync` (`src/sandbox/host-git.ts`): a fixed `-c`
   prefix (hooks and fsmonitor off, only the https transport plus local paths
   when user-initiated — `ext::`, ssh, `git://` and plain http refused — no
   attributes file outside the checkout, no credential helpers, no submodule
   recursion, no signing, explicit bare repositories only) and a minimal environment (`PATH`, `HOME`,
   proxy and CA variables, plus caller extras) with system config off and global
   config set to `/dev/null` — or to the file `LASTLIGHT_HOST_GIT_CONFIG_GLOBAL`
   names, an operator/test setting. Clones run from the sandboxes root, not the
   workspace. `tests/sandbox/host-git-guard.test.ts` fails on any direct git
   exec outside that module and `engine/github/git-auth.ts`.

   Before host git touches a checkout an agent has already had — the
   different-run refresh, the same-run base refresh, a checkpoint, and
   `post-review` reading the checkout — `sanitizeAgentGitDir` rebuilds
   `.git/config` from a harness template, empties `.git/hooks/` and removes
   `.git/info/attributes`. The template keeps only: the core format keys
   (`repositoryformatversion`, `filemode`, `bare = false`, `logallrefupdates`,
   and `ignorecase` / `precomposeunicode` / `symlinks` when present); the object
   format and partial-clone extensions with origin's `promisor` /
   `partialclonefilter`; `remote.origin.url` (pinned to
   `https://github.com/<owner>/<repo>.git` when the repository is known);
   `remote.origin.fetch` refspecs of the plain
   `+refs/heads/<b>:refs/remotes/origin/<b>` shape plus the base;
   `tagopt = --no-tags`; and clone-style `branch.<b>.remote` / `.merge`
   tracking. Any other repo-local config an agent set does not carry over to the
   next run. A git directory that cannot be trusted — `.git` as a file or
   symlink, a symlinked `config` / `objects` / `refs`, a `commondir`, object
   alternates, or a `config` that is not a regular, singly-linked file under
   1 MiB (a FIFO is refused before it is opened) — is refused: provisioning
   discards the checkout and re-clones, a checkpoint fails, and `post-review`
   does not use the local checkout. A `.git/info/exclude` that is not a regular,
   singly-linked file is removed. Git also writes files by path, so the same
   refusal covers a `HEAD`, `index`, `packed-refs` or `shallow` that is not a
   regular, singly-linked file and any symlink or special file at any depth
   under `.git/refs/` or `.git/objects/` (git creates locks, refs and loose
   objects inside them); and the sanitizer deletes `FETCH_HEAD` and
   `ORIG_HEAD` and leaves in `.git/logs/` only regular, singly-linked files in
   real directories, so a later fetch, `update-ref` or reflog append cannot
   write through a link the agent left. `post-review`'s base fetches also pass
   `--no-write-fetch-head`.

   The index is the agent's too, and a host `checkout` or `reset --hard`
   unlinks every index entry its target lacks, by the entry's name. So the
   sanitizer deletes `.git/index` (and a split index's `sharedindex.*`), every
   in-progress operation's state (`MERGE_*`, `CHERRY_PICK_HEAD`,
   `REVERT_HEAD`, `REBASE_HEAD`, `AUTO_MERGE`, `BISECT_*`, `sequencer/`,
   `rebase-merge/`, `rebase-apply/`) and lock files. The reuse refresh then
   runs `checkout -f -B <branch> FETCH_HEAD`, which builds the index from
   FETCH_HEAD's tree (files only the old head tracked become untracked and the
   clean removes them); the checkpoint restore's `checkout --force` does the
   same from its target; the same-run preserve path rebuilds the index with
   `read-tree HEAD` (`rebuildIndexFromHead`; the working tree is untouched,
   staged changes come back unstaged). A checkpoint take and `post-review`,
   whose host git never reads the index or writes the working tree, keep it
   (`keepWorkState`).

   **Agent-writable files: `src/sandbox/agent-fs.ts`.** Every other host-side
   read, write, append, copy or delete under a workspace goes through this one
   module (`readAgentFile` / `readAgentText`, `writeAgentFile`,
   `appendAgentFile`, `removeAgentPath`, `copyAgentTree`, `ensureAgentDir`,
   `assertInsideRoot`). It takes a trusted root plus a relative path checked
   segment by segment (no `..`, `.`, empty segment, leading `/` or backslash),
   refuses a symlink on any component (the root included), opens a leaf with
   `O_NOFOLLOW | O_NONBLOCK` and decides on the fd's `fstat` (a regular file
   with one link, inside the root by realpath), and reads at most a byte cap.
   Writes replace the leaf by temp-file-and-rename, so a planted link is
   replaced, never written through. Writes, creates and removes work inside a
   pinned parent — opened `O_DIRECTORY | O_NOFOLLOW`, its real path checked
   from the fd, and on Linux each child addressed as
   `/proc/self/fd/<fd>/<name>` — because a reused docker container can still
   run a process from an earlier phase that swaps a checked parent for a link;
   a recursive remove descends level by level through no-follow fds. Without
   `/proc` (macOS dev) the parent's inode is re-checked around the operation
   and a change is refused. Tree walks cap directories (10,000) and depth (64)
   as well as files and bytes; copies take regular files and directories
   only and skip (and count) everything else. A refusal throws `AgentFsError`
   (with a `code`) and logs a `warn`; the caller decides whether that fails the
   phase. Moved onto it so far: the fix-loop gate and PR journal reads
   (`fix-harvest.ts`; a refused file reads as absent), `excludeFromGit`
   (rewrites `.git/info/exclude`, replacing a non-regular one), script staging
   (`.lastlight-scripts/<step>/`), the skill / extension bundle dirs, and
   server-mode build-asset stage-in and harvest (a symlinked `.lastlight` or
   `<issueKey>` is replaced on stage-in and never harvested from; the harvest
   copies regular files into a private scratch dir first, capped at 2,000 files
   / 256 MiB). Also on it: `listAgentDir` (a directory listing, every component
   a real directory) and `walkAgentFiles` (an `lstat` walk of regular files —
   Node's recursive `readdirSync` follows a symlinked directory). The
   in-process pr-review handlers read and write `.lastlight/pr-review/` through
   it (`post-review`'s findings, units, coverage and hypotheses reads, its
   `disposition.json` write and the head-file reads that anchor a finding;
   `survey-units`' units, ingest and response files, whose `responses/` is
   removed and re-made without following a link — a symlinked component
   degrades the phase); so do the fan-out `context_file` read, the reviewer
   verdict fallback (head 256 KiB), the checkpoint's `.lastlight/` walk (a
   symlinked `.lastlight` holds nothing to checkpoint) and its restore (a link
   at a parent is replaced by a real directory, one at the leaf replaced, never
   written through).

   **Harness state stays out of the workspace.** What the harness records
   about a workspace for itself — the run marker and the checkpoint manifests —
   lives in `<sandboxes>-harness/<taskId>/` (`src/sandbox/workspace-state.ts`),
   a sibling of the sandboxes root that no backend mounts (docker mounts only
   the `sandboxes/<taskId>` subpath, smol shares the workspace, gondolin the
   checkout), so it needs no defence against the agent. The pre-upgrade copies
   (`<workDir>/.lastlight-run`, `.git/lastlight-manifest.json`) are read once
   through `agent-fs` and deleted; nothing writes there any more. On
   kubernetes the marker stays on the PVC, read by the clone init container
   (the harness never opens it), and checkpoints are off. Before host git runs
   in `<workDir>/<repo>`, provisioning requires it to be a real directory (a
   link is removed and the repo re-cloned), and `sanitizeAgentGitDir` refuses a
   checkout path that is not one. The build-asset store
   itself never stores or follows a link: harvests copy regular files only,
   `readBuffer` answers a symlinked or non-regular doc as missing, and `write`
   replaces a link at the name. `tests/sandbox/agent-fs-guard.test.ts` fails
   on a raw `fs` call on a workspace path in those files, and in every workflow
   port and `workflow-sources/` snapshot (pr-review's site manifest is read
   with `readAgentText`, exported from `lastlight-core/workflows`, capped at
   256 KiB). A Claude Code phase's published note
   paths are built from the walked names and must be plain paths under the
   run's notes dir; a name holding a backslash is refused. Notes and the token
   leak scan open each file `O_NONBLOCK` and decide on its `fstat`, so a FIFO
   renamed in after the walk is refused, not waited on; the leak scan streams
   each directory and caps entries, directories and depth, failing closed
   (`incomplete`) past any of them. A checkpoint bundle over 256 MiB is
   refused before it is read into memory. `sanitizeAgentGitDir` pins `.git`
   and does every rewrite and removal under it through that fd, and the skill
   and extension bundle copies go through agent-fs's pinned writers, so a
   process still running in the sandbox cannot redirect either by swapping a
   directory for a link.

   For a PR-diff workflow every path also runs `ensureBaseAvailable` — the fresh
   clone, the different-run refresh **and** the same-run preserve — so
   `origin/<base>` is current as of *this* phase rather than as of the run's
   first one. See the kubernetes backend's Workspace section above for why (a
   stale merge leaves the PR `dirty`, and GitHub builds no `pull_request`
   workflow for a `dirty` PR) and for the `remote.origin.fetch` refspec it adds
   so the agent's own `git fetch origin <base>` can refresh the ref too. It
   writes remote-tracking refs only — never HEAD, the index or the work tree.

   Every path that starts a **new** run also resets the two harness-owned
   files that live inside the checkout's own `.git/` — the fix loop's push
   gate (`.git/lastlight-verify.sh`, `resetVerifyScript`) and the PR journal
   (`.git/lastlight-notes`, `resetPrNotesJournal`). Both paths are stated
   once in `src/engine/fix-scratch.ts`.

   **Placement, not suppression, is what keeps them out of the pull request.**
   `.git/` is the repository, not the work tree: no pathspec walk enters it, so
   `git add -A` cannot see either file on any backend, with nothing to register
   anywhere. They used to sit at the root of the checkout and stay out of the PR
   because each backend added them to that checkout's local
   `.git/info/exclude` — and the kubernetes backend never got that code, so on
   k8s the harness's own scratch files were committed into the dependency PR
   (issue #256). A guarantee every new backend must re-implement is not a
   guarantee; the failure mode of forgetting is now a stale gate, which is
   recoverable and locally visible, rather than a committed file, which is
   neither.

   `.git/` rather than a workspace-root sibling because gondolin is the packaged
   default and mounts only cwd, so a `../` path is unreachable in the guest — a
   sibling gate would silently never run, and a sibling journal would silently
   never be written. `.git/` is *inside* cwd.

   The delete is therefore purely about **staleness**, and it is the only thing
   that clears either file: `git clean -fdx` does not enter `.git/`. The
   *same-run* preserve path deliberately skips both — a later phase of one run
   keeps the gate the first phase wrote, and the journal is drained per phase by
   the marker harvest rather than per run (see [State](/spec/10-state)). These
   two are the only things that path skips; the base-ref refresh above is not one
   of them, because it touches no file the checkout's phases can see. On the
   **kubernetes** backend the harness has no filesystem access to the PVC, so
   the same two deletes run inside the clone init container
   (`sandbox/k8s/init-clone.ts`), on exactly the same set of paths.

   The workflows invoke it as **`bash .git/lastlight-verify.sh`**, never
   `sh <script>`. The harness's own wrapper is `sh -c` (step 3 below) and
   `/bin/sh` in the sandbox image is dash, which rejects the `set -euo pipefail`
   the `fixing` skill has the agent open the script with — so `sh <script>` exited
   2 on line 2 and made the gate a constant RED in milliseconds, on every backend
   that runs this image. The loop still iterated, so it looked alive; what it
   could never do was go green. Naming the interpreter is what keeps the gate the
   harness scores identical to the one the agent ran and reported on — the agent
   executes the script directly, so its shebang is honoured there.

   That is the **unpushed** path, and it is the only path the harness-side gate
   still runs on. Both fix loops carry
   `until: (output) => output.includes("outcome=pushed tried=")` ahead of the
   `untilBash` gate, and `until` short-circuits it: once the agent reports
   `outcome=pushed`, the commit is on the branch, GitHub's checks are running
   against it, and a fresh container re-running a slower copy of that suite can
   change nothing — the gate's exit code only decides whether to spend another
   iteration. This deliberately leaves the agent's self-reported `gate=green` as
   the only local check *after* a push, which costs nothing that was not already
   given up: the gate runs after the push in this flow and so never gated it.
   See [Workflow engine](/spec/06-workflow-engine) → "The fix family's push
   short-circuit" for the full trade-off.

   The gate is also **recorded**: the marker harvest reads it (never drains it —
   it is the live gate the next iteration runs) onto
   `scratch.fixMarkers.verifyScript`, where the admin run detail panel renders
   it. The script is authored by the agent being gated and `untilBash` only
   reads its exit code, so recording it is the hardening 09-state-machine.md §S1
   asks for in place of validating its contents. That read resolves the checkout
   from the run ROW's `repo` column — not `context.repo`, which the dispatcher
   consumes and never persists, and which silently resolved every fix run's gate
   and journal to nothing. See [State](/spec/10-state).
2. **Spawn** — `docker run -d` or VM start. Container/VM mapped to the
   `taskId` in `activeContainers`.
3. **Run** — `docker exec -i -w <cwd> {container} sh -c "agentic-pi run ..."`
   with streaming stdout. Stderr captured to a tail buffer for error
   reporting. Deterministic bash steps (and an `iterate` loop's `untilBash`
   check) take the non-agent path: `DockerSandbox.runCommand` runs
   `docker exec --user agent -w <cwd> … sh -c <cmd>` and returns the exit code
   + captured stdout/stderr instead of an agent event stream. A script-file
   step is first staged as a workspace-root sibling beside the skill bundle
   (`.lastlight-scripts/<step>/`, its input files under `inputs/`) and run as
   `sh <path>`.
4. **Teardown** — `docker rm -f` on completion or error (the *container* only).
5. **Workspace reaping (issue #106)** — the on-disk clone under
   `$STATE_DIR/sandboxes/<taskId>/` is reaped separately from the container, by
   `reapSandboxWorkspace()` (`src/sandbox/reap.ts` — path-escape guard +
   live-container skip). A run's dir is removed on admin cancel
   (`admin/routes.ts`), and an *ephemeral* (`policy.workspace: per-run`)
   run's dir is removed when the run succeeds
   (`cleanup.sandbox.reapOnCompletion`, default on): the bridge's finish hook,
   which runs once per run, calls `reapSucceededRunWorkspace`
   (`src/workflows/durable/reap.ts`) and then collects the workspace's
   artifact namespace. A failed run's dir is kept for post-mortem, and the
   per-target workspaces are a warm cache the sweep owns. An hourly in-harness direct-cron sweep
   (`src/cron/sandbox-sweep.ts`, config `cleanup.sandbox.*`) removes non-live
   dirs older than `retentionHours` and LRU-evicts beyond `maxDirs`, bounding
   the reusable per-PR cache. Replaces the retired host cron
   (`scripts/cleanup-sandboxes.sh`, now manual-only). The agent can leave a
   directory without owner write or search permission, which a plain
   recursive rm cannot empty, so the reaper (and every other removal of an
   agent-written tree: a discarded checkout, an artifact upload's scratch dir)
   uses `removeAgentTree` (`agent-fs.ts`): it pins the parent no-follow and
   removes level by level through no-follow directory fds (a link is unlinked,
   never descended, and a level swapped for a link mid-removal is not
   followed), giving each real directory owner rwx before emptying it.
6. **Boot-time cleanup** — `cleanupOrphanedSandboxes()` (`sandbox/index.ts:12–26`)
   kills any leftover `lastlight-sandbox-*` containers from prior
   crashes.

## Invariants

- **One container, one phase.** No sharing between phases or
  workflows. The container's blast radius is one phase's execution.
- **No host network for the sandbox.** Both sandbox networks are
  declared `internal: true`. A sandbox can reach its own network's egress
  firewall, the collector and the model gateway — not the other mode's
  firewall, not the harness HTTP server, not the admin dashboard, not the
  proxy-egress network directly. (Other sandboxes on the same network, and
  their dependency services, are reachable: an accepted risk, see
  [Dependency services](#dependency-services).)
- **Allowlist is a single source of truth.** Both backends read the
  same constant. A change to allowed hosts is one file edit.
- **The harness writes no agent context into the workspace.** It travels
  as text (`run()` option or the stdin frame) on every backend.
- **No secret reaches the sandbox by file.** It mounts its own workspace
  and the owner's package and repo's toolchain caches, never the rest of the data volume; the App PEM is
  never forwarded at all.
- **A checkout's `.git/` is untrusted input to the harness.** Host git runs
  through `hostGit` only, and a reused checkout's git directory is rebuilt from
  a template (or the checkout re-cloned) before host git acts on it.
- **A turn gets its own model's credential; web-search keys are gated.**
  The agent always needs to reason, but only with the model it is
  running; it only sometimes needs the public web. With the model gateway
  on, a search key stays in the gateway like a model key.
- **Pre-population is best-effort.** A pre-clone failure logs and
  proceeds; the agent will clone itself if needed.
- **TLS is not terminated.** Hostname-based filtering only — see the
  caveat above.

## Current implementation

| Piece | File |
|---|---|
| `executeAgent` / `executeCommand` + `prepareRun` (token mint, env) | `src/engine/agent-executor.ts` |
| Sandbox port + `sandboxFor` factory + adapters + `FakeSandbox` | `src/sandbox/sandbox.ts` |
| Orchestrator (`withSandbox` / `runSandboxedAgent` / `runSandboxedCommand`) | `src/engine/executors/orchestrator.ts` |
| Shared executor helpers (staging, accumulator, finalize, `withoutGitHubCredentials` / `githubAuthEnvFrom`) | `src/engine/executors/shared.ts` |
| `ExecutorConfig`, `GitAccessProfile`, profiles | `src/engine/github/profiles.ts` |
| Token minting + downscope | `src/engine/github/git-auth.ts` |
| Docker container driver (wrapped by the DockerSandbox adapter) | `src/sandbox/docker.ts` |
| smol micro-VM driver (wrapped by the SmolSandbox adapter, experimental) | `src/sandbox/smol.ts` |
| Sandbox dispatch + orphan cleanup | `src/sandbox/index.ts` |
| Host-side git (`hostGit`, `sanitizeAgentGitDir`) | `src/sandbox/host-git.ts` |
| Workspace reaping (safe remove + live-container guard) | `src/sandbox/reap.ts` |
| Backstop TTL/LRU sweep (hourly direct cron) | `src/cron/sandbox-sweep.ts` |
| Sandbox image names + availability probe | `src/sandbox/images.ts` (`SANDBOX_IMAGE`, `SANDBOX_IMAGE_QA`, `qaImageAvailable`) |
| Browser-QA image | `sandbox-qa.Dockerfile`; bundled driver `skills/browser-qa/scripts/agent-browser.mjs` |
| Egress allowlist (source) | `src/sandbox/egress-allowlist.ts` |
| Firewall config generator | `src/sandbox/egress-firewall-config.ts` |
| Container entrypoint | `deploy/sandbox-entrypoint.sh` |
| Docker compose (firewall topology) | `docker-compose.yml` |
| Event shim (agent → JSONL) | `src/engine/event-shim.ts` |

## Rebuild notes

- **Pick your isolation level deliberately.** A re-implementation can
  choose container, VM, or unikernel — but the *contract* is the
  same: default-deny network, scoped token, isolated FS. Don't drop
  any of those by accident.
- **The whole agent goes in the box, not just its tools.** A reimpl
  that runs the agent on the host and marshals individual tool calls
  out to a sandbox (the tools-in-sandbox model) re-creates the
  host/container seam this design avoids — every tool then has to
  remember to route through the executor, and one that forgets gets
  host access. Wrap the runtime, not each tool. See ADR-0001.
- **Don't rely on HTTP_PROXY env vars.** Most SDKs ignore them. SNI
  peek + DNS sinkhole is what works generally; if you can do real
  TLS termination, do that — but only after exhausting the cheaper
  options.
- **The allowlist is data.** Keep it in one place, generate firewall
  configs from it, validate at boot. A drift between the harness's
  allowlist and the firewall's allowlist is silent and ugly.
- **Profile permissions are the audit trail.** A re-implementation
  should pick the smallest permission set that lets each workflow do
  its job. Over-broad profiles will be regretted the first time a
  prompt-injected attacker tries to escalate.
- **`unrestrictedEgress` should be opt-in per step, not per
  workflow.** Steps that need broad web access (explore research)
  should declare it; phases that don't (executor commits) inherit
  strict mode.
- **The PEM gate is not a knob; it's a wall.** A re-implementation
  that adds a "trust me, always materialize the PEM" option will be
  exploited.
- **Pre-population is an optimisation, not a contract.** The agent's
  prompt should assume the workspace might be empty; pre-population
  is a fast path, not the only path.
