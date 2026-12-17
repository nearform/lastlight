#!/usr/bin/env bash
# Sandbox container entrypoint — runs as root after volumes are mounted.
# Used only when LASTLIGHT_SANDBOX=docker (the gondolin sandbox runs in
# process and doesn't go through this script). Fixes permissions, writes the
# AGENTS.md fallback, then drops to the agent user via gosu.
set -euo pipefail

AGENT_HOME="/home/agent"
WORKSPACE="$AGENT_HOME/workspace"
# LASTLIGHT_WORKSPACE is set as image-level ENV in sandbox.Dockerfile so it's
# visible to every `docker exec` call the harness makes (not just the
# entrypoint's PID-1 tree). It shows up in this shell's env via that
# mechanism; no export needed here. (LASTLIGHT_GIT_CREDENTIALS is now inert —
# git auth comes from GIT_CONFIG_* extraheader env, not a credentials file.)

# ── Fix workspace ownership (bind-mounts may be root-owned on macOS) ──
chown -R agent:agent "$WORKSPACE" 2>/dev/null || true
chown agent:agent "$AGENT_HOME"

# Ensure ~/.config exists and is agent-owned before any root-side mkdir
# below claims it (some tools write here at startup).
mkdir -p "$AGENT_HOME/.config"
chown agent:agent "$AGENT_HOME/.config"

# ── Shared package-manager cache (issue #107) ──
# /cache is a Docker named volume shared across every sandbox so npm / pnpm /
# yarn reuse already-downloaded tarballs. A freshly-created volume is root-owned,
# and a cache seeded by an older image (when `agent` had a different UID) leaves
# children owned by the wrong UID — which blocks npm/pnpm/yarn writes (e.g.
# /cache/npm/_logs). Self-heal: if the subdir OR any immediate child isn't
# agent-owned, chown -R it. The recursive pass runs only when something is
# actually wrong, so a warm, correctly-owned cache stays cheap.
if [ -d /cache ]; then
  for sub in npm pnpm yarn uv; do
    mkdir -p "/cache/$sub"
    if [ -n "$(find "/cache/$sub" -maxdepth 1 ! -user agent -print -quit 2>/dev/null)" ]; then
      chown -R agent:agent "/cache/$sub" 2>/dev/null || true
    fi
  done
fi

# ── Per-repo toolchain cache ──
# /repo-cache is a named volume of the target repo's own (Cargo, Go modules,
# Gradle, Maven — caches that can hold executable config, so never shared across
# repos; see repoCacheVolume in src/sandbox/docker.ts). Mounted only for a phase
# with one trusted repo. Same self-heal as /cache: a new volume is root-owned.
if [ -d /repo-cache ]; then
  for sub in cargo go-mod gradle m2; do
    mkdir -p "/repo-cache/$sub"
    if [ -n "$(find "/repo-cache/$sub" -maxdepth 1 ! -user agent -print -quit 2>/dev/null)" ]; then
      chown -R agent:agent "/repo-cache/$sub" 2>/dev/null || true
    fi
  done
fi

# No secrets reach this container by file: the harness's data volume is not
# mounted (only this task's workspace and the shared package cache are), and
# the only GitHub credential is the minted, profile-scoped token in the env.

# ── AGENTS.md — agentic-pi auto-loads this from cwd as the agent's
# system context (same convention as CLAUDE.md). ──
if [ ! -f "$WORKSPACE/AGENTS.md" ]; then
  cat /app/agent-context/*.md > "$WORKSPACE/AGENTS.md" 2>/dev/null || true
fi
chown agent:agent "$WORKSPACE/AGENTS.md" 2>/dev/null || true

# ── Git identity + auth ──
# Nothing to configure here. The harness sets the bot identity
# (GIT_AUTHOR_*/GIT_COMMITTER_*) and a github.com-scoped `http.extraheader`
# (Basic x-access-token:<token>) via GIT_CONFIG_* env in `agentGitIdentityEnv`,
# which reaches every `docker exec` the harness makes — no on-disk credentials
# file, no --system git config, no charset guard needed. See
# src/sandbox/git-http-auth.ts.

# ── Sentinel for harness waitForReady() ──
touch "$WORKSPACE/.ready"
chown agent:agent "$WORKSPACE/.ready"

# ── Drop to agent user ──
exec gosu agent "$@"
