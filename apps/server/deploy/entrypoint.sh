#!/usr/bin/env bash
# Last Light Docker entrypoint
# Links secrets, ensures state dirs, then starts the harness.
set -euo pipefail

# Secrets live in the consolidated deployment folder (instance/secrets). Fall
# back to the legacy standalone secrets/ mount for pre-migration deployments.
SECRETS="/app/instance/secrets"
[ -d "$SECRETS" ] || SECRETS="/app/secrets"
APP_DIR="/app"
STATE_DIR="${STATE_DIR:-/app/data}"

# Materialize secrets into the writable /app layer, owned by `lastlight` (mode
# 600). We COPY rather than symlink: the source lives on a read-only mount owned
# by whatever uid created it on the host (often 1000), while the harness runs as
# `lastlight` (uid-pinned 10001) via gosu below. A symlink would leave the
# unreadable 600 source in place and the harness would EACCES on it. root (this
# entrypoint, pre-gosu) bypasses the source perms to read+copy; the chown then
# hands the copy to lastlight. Same pattern as the PEM→state-volume copy below.
# rm -f first so a stale symlink from an older image isn't written through.
for f in .env; do
  if [ -f "$SECRETS/$f" ]; then
    rm -f "$APP_DIR/$f"
    cp "$SECRETS/$f" "$APP_DIR/$f"
    chown lastlight:lastlight "$APP_DIR/$f"
    chmod 600 "$APP_DIR/$f"
    echo "Copied $f from secrets volume"
  fi
done

# GitHub App private key(s) — same copy+chown so the in-process Octokit (which
# also runs as lastlight) can read them.
for pem in "$SECRETS"/*.pem; do
  if [ -f "$pem" ]; then
    dest="$APP_DIR/$(basename "$pem")"
    rm -f "$dest"
    cp "$pem" "$dest"
    chown lastlight:lastlight "$dest"
    chmod 600 "$dest"
    echo "Copied $(basename "$pem") from secrets volume"
  fi
done

# Ensure state directory structure exists and is owned by lastlight.
# agent-sessions/ is where agentic-pi's event shim writes JSONL envelopes
# the dashboard reads (path is set by LASTLIGHT_SESSIONS_DIR).
mkdir -p "$STATE_DIR"/{logs,sandboxes,agent-sessions}
# Claim ownership of the volume — but ONLY when it isn't already ours. A blind
# `chown -R` over $STATE_DIR ran on EVERY boot and, on a busy instance, walked
# >1.5M files (sandboxes/ holds cloned repos incl. node_modules): ~3 minutes of
# IOPS on a GCP persistent disk, blocking the harness the whole time — the bulk
# of deploy downtime — despite every file already being uid 10001 (the harness
# AND the sandbox `agent` user share that uid, so nothing here is foreign-owned).
# Gate on the top dir's owner: a fresh/first-boot volume is root-owned → do the
# one-time recursive claim; steady state is already `lastlight` → skip instantly.
# The newly-created subdirs above are chowned unconditionally (cheap, and they
# may be new even on an already-claimed volume).
chown lastlight:lastlight "$STATE_DIR"/{logs,sandboxes,agent-sessions}
if [ "$(stat -c %U "$STATE_DIR" 2>/dev/null)" != "lastlight" ]; then
  echo "Claiming $STATE_DIR ownership (first boot / uid change) — one-time…"
  chown -R lastlight:lastlight "$STATE_DIR"
fi

# Source .env if available
if [ -f "$APP_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

# The GitHub App key lives in /app (copied above) and nowhere else. Older
# images also copied it to $STATE_DIR/secrets/app.pem for a sandbox-side App
# auth path that no longer exists, and older .env files pointed
# GITHUB_APP_PRIVATE_KEY_PATH at that copy. Repoint such a path at the
# matching key in /app (the exported value wins over the .env the harness
# inherits, so the host's .env needs no edit), then remove the copy. Runs after
# .env is sourced so it sees the effective value.
LEGACY_PEM="$STATE_DIR/secrets/app.pem"
LEGACY_PEM_CHOICE="$STATE_DIR/.app-key-name"
case "${GITHUB_APP_PRIVATE_KEY_PATH:-}" in
  *data/secrets/app.pem)
    match=""
    if [ -f "$LEGACY_PEM" ]; then
      for pem in "$APP_DIR"/*.pem; do
        if [ -f "$pem" ] && cmp -s "$pem" "$LEGACY_PEM"; then match="$pem"; break; fi
      done
    else
      # The copy is already gone: an earlier boot moved the path and recorded
      # which key it matched. Without that record, use the one key in /app if
      # there is exactly one. (An array, not `set --`: "$@" is the harness
      # command exec'd below.)
      chosen="$(cat "$LEGACY_PEM_CHOICE" 2>/dev/null || true)"
      pems=("$APP_DIR"/*.pem)
      if [ -n "$chosen" ] && [ -f "$APP_DIR/$chosen" ]; then match="$APP_DIR/$chosen"
      elif [ "${#pems[@]}" -eq 1 ] && [ -f "${pems[0]}" ]; then match="${pems[0]}"; fi
    fi
    if [ -n "$match" ]; then
      export GITHUB_APP_PRIVATE_KEY_PATH="$match"
      # Only the file NAME, so a later boot finds the same key after the copy
      # is gone, even with several keys in instance/secrets/.
      basename "$match" > "$LEGACY_PEM_CHOICE"
      chown lastlight:lastlight "$LEGACY_PEM_CHOICE"
      echo "GITHUB_APP_PRIVATE_KEY_PATH points at the legacy data-volume copy; using $match instead (update .env to ./$(basename "$match") to silence this)"
    else
      echo "WARNING: GITHUB_APP_PRIVATE_KEY_PATH points at the legacy copy $LEGACY_PEM and no single key in $APP_DIR matches it, so it is left as is. Point it at your key in instance/secrets/." >&2
    fi
    ;;
esac
case "${GITHUB_APP_PRIVATE_KEY_PATH:-}" in
  *data/secrets/app.pem) ;;
  *)
    if [ -e "$LEGACY_PEM" ]; then
      rm -f "$LEGACY_PEM"
      rmdir "$STATE_DIR/secrets" 2>/dev/null || true
      echo "Removed the legacy App key copy from the data volume"
    fi
    ;;
esac

# Docker socket access for the harness (LASTLIGHT_SANDBOX=docker). The socket
# is bind-mounted from the host, so its mode and owner ARE the host's: never
# chmod/chgrp it (a chmod 666 here made it world-writable on the host, giving
# every local account root-equivalent Docker access). Instead give `lastlight`
# membership of whatever group owns the socket. The host's docker GID rarely
# matches the image's `docker` group, so look the GID up and, when no group in
# the image has it, create `dockersock` with it. gosu reads /etc/group when it
# drops privileges below, so the new membership takes effect for the harness.
#
# GID 0 (root-owned socket — Docker Desktop's VM, rootless Docker): join the
# `root` group. In this image no file is reachable through root-group
# permissions that isn't already world-accessible (only /tmp-style dirs and
# dpkg/apt lock files), and the socket itself is already root-equivalent, so
# this grants nothing beyond the Docker access the harness needs.
#
# Only the docker backend uses the socket. When LASTLIGHT_SANDBOX names an
# in-process backend (gondolin, none), agent tooling and command phases run in
# THIS container, so socket access would hand them the host's Docker daemon:
# skip it. (A backend chosen in config.yaml instead is not visible here; the
# harness warns at boot when the socket is mounted but unused. Remove the mount
# with a compose override in that case.)
DOCKER_SOCK=/var/run/docker.sock
case "${LASTLIGHT_SANDBOX:-docker}" in
  docker) socket_wanted=1 ;;
  *) socket_wanted=0 ;;
esac
if [ -S "$DOCKER_SOCK" ] && [ "$socket_wanted" = "0" ]; then
  echo "WARNING: $DOCKER_SOCK is mounted but LASTLIGHT_SANDBOX=$LASTLIGHT_SANDBOX does not use it; not granting lastlight access. Remove the mount." >&2
fi
if [ -S "$DOCKER_SOCK" ] && [ "$socket_wanted" = "1" ]; then
  sock_gid="$(stat -c %g "$DOCKER_SOCK")"
  sock_group="$(getent group "$sock_gid" | cut -d: -f1 || true)"
  if [ -z "$sock_group" ]; then
    # A container restart keeps /etc/group, so `dockersock` may already exist
    # with the GID of an earlier socket.
    if getent group dockersock >/dev/null; then
      groupmod -g "$sock_gid" dockersock
    else
      groupadd -g "$sock_gid" dockersock
    fi
    sock_group=dockersock
  fi
  usermod -aG "$sock_group" lastlight
  if [ "$sock_gid" = "0" ]; then
    echo "Docker socket is owned by GID 0; added lastlight to the root group for socket access"
  else
    echo "Docker socket access: lastlight joined group $sock_group (GID $sock_gid)"
  fi
  case "$(stat -c %A "$DOCKER_SOCK")" in
    ????rw*) ;;
    *) echo "WARNING: $DOCKER_SOCK is not group read/write ($(stat -c %A "$DOCKER_SOCK")); the docker sandbox backend will fail. Fix the socket's mode on the host — the container does not change it." >&2 ;;
  esac
fi

echo "Starting Last Light (state: $STATE_DIR)..."
# Drop to non-root before exec'ing the harness.
exec gosu lastlight "$@"
