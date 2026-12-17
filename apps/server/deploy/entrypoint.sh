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

# Fix Docker socket permissions — host GID may differ from container docker group
if [ -S /var/run/docker.sock ]; then
  chmod 666 /var/run/docker.sock
fi

echo "Starting Last Light (state: $STATE_DIR)..."
# Drop to non-root before exec'ing the harness.
exec gosu lastlight "$@"
