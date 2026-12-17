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

# The GitHub App key lives in /app (copied above) and nowhere else. Older
# images also copied it to $STATE_DIR/secrets/app.pem for a sandbox-side App
# auth path that no longer exists — and every docker sandbox mounted that
# volume, as the same UID. Remove the leftover copy. A deployment whose .env
# still points GITHUB_APP_PRIVATE_KEY_PATH at it keeps it (removing it would
# fail the boot) and is told to move the path to ./app.pem.
if [ -e "$STATE_DIR/secrets/app.pem" ]; then
  if grep -qs 'data/secrets/app.pem' "$APP_DIR/.env"; then
    echo "WARNING: GITHUB_APP_PRIVATE_KEY_PATH points at $STATE_DIR/secrets/app.pem. Set it to ./app.pem and restart so this copy can be removed." >&2
  else
    rm -f "$STATE_DIR/secrets/app.pem"
    rmdir "$STATE_DIR/secrets" 2>/dev/null || true
    echo "Removed the legacy App key copy from the data volume"
  fi
fi

# Source .env if available
if [ -f "$APP_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

# Fix Docker socket permissions — host GID may differ from container docker group
if [ -S /var/run/docker.sock ]; then
  chmod 666 /var/run/docker.sock
fi

echo "Starting Last Light (state: $STATE_DIR)..."
# Drop to non-root before exec'ing the harness.
exec gosu lastlight "$@"
