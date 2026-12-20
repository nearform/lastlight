#!/usr/bin/env bash
# Sandbox container entrypoint — runs as root after volumes are mounted.
# Used only when LASTLIGHT_SANDBOX=docker (the gondolin sandbox runs in
# process and doesn't go through this script). Fixes permissions, writes the
# readiness marker, then drops to the agent user via gosu.
#
# $WORKSPACE is writable by the agent and is reused across phases and runs, so
# anything an earlier phase left there (a symlink, a FIFO, a directory) is
# untrusted. This script, running as root, never writes a file inside it.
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

# ── Package-manager cache (issue #107) ──
# /cache is the target owner's own Docker named volume (one per GitHub owner;
# see pkgCacheVolume in src/sandbox/docker.ts), shared by that owner's repos so
# npm / pnpm / yarn / uv reuse already-downloaded tarballs. Mounted only for a
# phase with one trusted repo (never a fork PR). A freshly-created volume is root-owned,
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
# mounted (only this task's workspace and the package caches are), and
# the only GitHub credential is the minted, profile-scoped token in the env.

# ── Agent context ──
# Nothing to write here. The harness hands the bot's persona + hard rules to
# agentic-pi as text, on the first line of its stdin (the frame read by
# `--stdin-secrets`), never as a file in the workspace.

# ── Git identity + auth ──
# Nothing to configure here. The harness sets the bot identity
# (GIT_AUTHOR_*/GIT_COMMITTER_*) and a github.com-scoped `http.extraheader`
# (Basic x-access-token:<token>) via GIT_CONFIG_* env in `agentGitIdentityEnv`,
# which reaches every `docker exec` the harness makes — no on-disk credentials
# file, no --system git config, no charset guard needed. See
# src/sandbox/git-http-auth.ts.

# ── Sentinel for harness waitForReady() ──
# Whatever sits at .ready (a link to a root-owned file, a directory) is removed
# without being followed, and the marker is created by the agent user, with
# noclobber, so root never opens a path inside the workspace.
rm -rf -- "$WORKSPACE/.ready"
gosu agent sh -c 'set -C; : > "$1"' sh "$WORKSPACE/.ready"

# ── Drop to agent user ──
exec gosu agent "$@"
