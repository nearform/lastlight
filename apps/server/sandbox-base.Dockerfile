# Shared heavy base for the Last Light sandbox images.
#
# This image holds everything STABLE and SLOW: the Debian toolchain, fnm +
# multiple Node versions, semgrep/gitleaks, uv, and the pinned `agent` user.
# Both leaf images build FROM it and add only their thin, frequently-changing
# tail (agentic-pi + entrypoint):
#
#   sandbox-base  (this file)         node24 + fnm + semgrep/gitleaks + uv
#     ├── sandbox.Dockerfile          FROM base + agentic-pi
#     └── sandbox-qa.Dockerfile       FROM base + Chromium/Playwright + tail
#
# The split exists for build-cache reasons: sandbox-qa bakes a ~300 MB Chromium.
# When Chromium sat on top of the frequently-changing base (agentic-pi pin,
# agent-context), every version bump re-downloaded it. Making Chromium a child
# of THIS stable base instead means an agent-context edit or agentic-pi bump
# rebuilds only the small tail — Chromium stays cached.
#
# Nothing frequently-changing belongs in this file. If you add a layer here,
# it invalidates BOTH leaf images (including the Chromium download), so keep it
# to genuinely-stable toolchain only.
#
# Build order matters — build this first:
#   docker compose --profile build-only build sandbox-base sandbox sandbox-qa
FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git ripgrep curl jq ca-certificates gettext-base gosu \
    build-essential pkg-config python3 unzip \
    && rm -rf /var/lib/apt/lists/*

# fnm for ON-DEMAND Node switching so repos pinning a specific Node via .nvmrc /
# package.json#engines just work. The base's own system Node (24, from the
# node:24-slim image at /usr/local/bin) is the default; we deliberately DON'T
# pre-bake extra Node versions — that baked ~430 MB of toolchains for versions
# most runs never touch. Instead a repo pinning another version triggers
# `fnm install` + `fnm use` via the bashrc hook below, fetching from nodejs.org
# (on the sandbox egress allowlist, so it works under strict mode).
#
# CRITICAL: FNM_DIR is root-owned but the agent runs NON-ROOT (uid 10001), and
# `fnm install` writes the fetched Node into `$FNM_DIR/node-versions/`. `chmod
# -R a+rX` alone (read/execute, no write) means that on-demand install EACCESes
# and the hook silently falls back to system Node 24 — so a repo's .nvmrc pin is
# ignored. Both mutable dirs (`multishells` per-shell symlinks, `node-versions`
# on-demand installs) must be world-writable; sticky (1777) like /tmp.
# A UTF-8 locale for every process in the sandbox. Without it, Python-based
# tools decode files as ASCII: opengrep died loading rules/review.yaml on an em
# dash in a comment (exit 2, empty stdout), so every pr-review `patterns` run
# degraded to zero findings, and packages/code-facts' opengrep tests failed in
# Last Light's own guardrails gate. Inherited by sandbox and sandbox-qa.
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
ENV FNM_DIR=/usr/local/share/fnm
ENV PATH=$FNM_DIR/aliases/default/bin:$PATH

# Every file this image downloads is pinned to a version AND a SHA-256 in
# packages/code-facts/toolchain.json and fetched through deploy/fetch-pinned.sh,
# which refuses a download whose digest differs from its pin. No installer
# script is piped to a shell. To bump a tool, see the `$comment` in
# toolchain.json. `TARGETARCH` is set by BuildKit and picks the linux row.
ARG TARGETARCH
ARG PINS=/usr/local/share/lastlight-pins
COPY packages/code-facts/toolchain.json apps/server/deploy/fetch-pinned.sh $PINS/

# fnm: the pinned release binary (it was the unpinned fnm.vercel.app installer).
RUN case "${TARGETARCH:-amd64}" in \
      arm64) P=linux-arm64 ;; \
      amd64) P=linux-x64 ;; \
      *) echo "unsupported TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && sh $PINS/fetch-pinned.sh $PINS/toolchain.json image fnm "$P" /tmp/fnm.zip \
 && mkdir -p "$FNM_DIR" \
 && unzip -q /tmp/fnm.zip fnm -d "$FNM_DIR" \
 && rm /tmp/fnm.zip \
 && chmod 755 "$FNM_DIR/fnm" \
 && ln -s "$FNM_DIR/fnm" /usr/local/bin/fnm \
 && chmod -R a+rX "$FNM_DIR" \
 && mkdir -p "$FNM_DIR/multishells" "$FNM_DIR/node-versions" \
 && chmod 1777 "$FNM_DIR/multishells" "$FNM_DIR/node-versions"

# Source fnm in every bash invocation (interactive or not). BASH_ENV makes
# non-interactive `bash -c` read this file — that's how opencode's bash tool
# inherits the right node version when it runs `npm ci` inside a repo with
# an .nvmrc pinning Node 24.
RUN printf '%s\n' \
    'export FNM_DIR=/usr/local/share/fnm' \
    'export PATH="$FNM_DIR:$PATH"' \
    '# --shell bash is required: when sourced via BASH_ENV the parent process' \
    '# is not a shell so fnm cannot auto-detect.' \
    'eval "$(fnm env --shell bash --use-on-cd --version-file-strategy=recursive)"' \
    '# The cd hook fires only on cd. Tools often launch `bash -c "..."` with' \
    '# cwd already set via the spawn options — no cd happens — so also' \
    '# auto-switch on shell start when the cwd has a version file.' \
    'if [ -f "$PWD/.nvmrc" ] || [ -f "$PWD/.node-version" ]; then' \
    '  fnm use --silent-if-unchanged 2>/dev/null \' \
    '    || { fnm install 2>/dev/null && fnm use --silent-if-unchanged 2>/dev/null; } \' \
    '    || true' \
    'fi' \
    > /etc/bash.bashrc.fnm \
 && printf '\n[ -r /etc/bash.bashrc.fnm ] && . /etc/bash.bashrc.fnm\n' >> /etc/bash.bashrc \
 && ln -s /etc/bash.bashrc.fnm /etc/profile.d/fnm.sh
# Source the fnm file directly — Debian's /etc/bash.bashrc bails early on
# non-interactive shells (`[ -z "$PS1" ] && return`), so pointing BASH_ENV
# at it would skip our setup for `bash -c` invocations (which is the path
# the agent's bash tool uses).
ENV BASH_ENV=/etc/bash.bashrc.fnm

# pnpm / yarn via corepack. The base ships only npm, but repos pinning pnpm
# (pnpm-lock.yaml + a `packageManager` field) need a `pnpm` on PATH. `corepack
# enable` — run HERE as root — drops root-owned pnpm/yarn shims into
# /usr/local/bin; the non-root agent user can't do this itself at runtime (both
# `npm i -g pnpm` and `corepack enable` EACCES on the root-owned /usr/local, the
# exact failure seen when a build hit `pnpm: command not found`). The shims
# resolve each repo's pinned version at run time into the agent's writable
# corepack cache (~/.cache/node), and are Node-version-agnostic so they keep
# working after fnm switches Node. COREPACK_ENABLE_DOWNLOAD_PROMPT=0 keeps that
# first-run fetch non-interactive (a y/N prompt would hang the bash tool).
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# Scanners, fetched per-ARCH and PINNED by version and digest in
# `packages/code-facts/toolchain.json` — the single source of truth the facts
# envelope stamps and the eval preflight refuses on (WP2 of the retired
# review-evidence-pipeline plan; see docs/plans/deterministic-pr-levers.md).
# Versions are read from it here, never repeated as Dockerfile ARGs, so the
# image and the stamp cannot drift apart.
#
# Two scanners on purpose: semgrep belongs to the separate `security-review`
# workflow; OPENGREP is the engine slot for the pr-review `patterns` family
# (locked decision 7 — Semgrep's registry-rules licence plausibly excludes a
# review product; the `opengrep` npm name is an empty stub, so it is fetched as
# a release binary, never from npm). semgrep is pinned to the manifest version.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip pipx \
    && SEMGREP_VERSION="$(jq -er '.binaries.semgrep.version' $PINS/toolchain.json)" \
    && PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install "semgrep==${SEMGREP_VERSION}" \
    && case "${TARGETARCH:-amd64}" in \
      arm64) P=linux-arm64 ;; \
      amd64) P=linux-x64 ;; \
      *) echo "unsupported TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && sh $PINS/fetch-pinned.sh $PINS/toolchain.json binaries gitleaks "$P" /tmp/gitleaks.tgz \
    && tar -xzf /tmp/gitleaks.tgz -C /usr/local/bin gitleaks \
    && rm /tmp/gitleaks.tgz \
    && sh $PINS/fetch-pinned.sh $PINS/toolchain.json binaries opengrep "$P" /usr/local/bin/opengrep \
    && chmod +x /usr/local/bin/opengrep \
    && gitleaks version && opengrep --version \
    && apt-get purge -y python3-pip \
    # Drop the pip/pipx download + build caches semgrep's install leaves behind
    # (~tens of MB baked into this layer otherwise).
    && rm -rf /var/lib/apt/lists/* /root/.cache /tmp/pip-* /tmp/*.whl

# uv — fast, isolated Python runner for `type: script` (runtime: python) phases.
# Single static binary; `uv run script.py` honours PEP 723 inline dependency
# blocks and resolves them into a cached venv (UV_CACHE_DIR is pointed at the
# shared /cache volume at runtime, mirroring the npm/pnpm/yarn cache wiring).
# The pinned release tarball (uv + uvx), checked against its digest.
RUN case "${TARGETARCH:-amd64}" in \
      arm64) P=linux-arm64 ;; \
      amd64) P=linux-x64 ;; \
      *) echo "unsupported TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && sh $PINS/fetch-pinned.sh $PINS/toolchain.json binaries uv "$P" /tmp/uv.tgz \
 && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 --wildcards '*/uv' '*/uvx' \
 && rm /tmp/uv.tgz \
 && uv --version

# Create non-root agent user, UID/GID pinned to 10001 to MATCH the harness
# `lastlight` user (see Dockerfile: `useradd -u 10001 lastlight`). The
# entrypoint chowns the bind-mounted workspace to `agent`; per-PR workspaces
# are persistent and reused across runs (issue #107), so the harness re-stages
# skills into them on the next run. If `agent` lands on the default
# uid (1001) those files become unwritable by the harness (10001) on reuse —
# EACCES, and the review silently runs with no skill. Sharing the uid
# keeps the reused workspace mutually writable by both the agent (in-container)
# and the harness (host). Also self-heals dirs left at 1001 by older images:
# the entrypoint's `chown -R agent:agent` re-owns them to 10001 on next reuse.
RUN groupadd -g 10001 agent && useradd -m -s /bin/bash -u 10001 -g 10001 agent
