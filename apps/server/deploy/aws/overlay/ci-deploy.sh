#!/usr/bin/env bash
# Deploy entry point on the AWS host, run by the deploy SSM document as the service user:
#   ci-deploy.sh fast|full
# Install it once, on the host, as the service user:
#   install -m 0755 ci-deploy.sh ~/ci-deploy.sh
# The deploy role can run this script but cannot change it.
#
# fast  bring the overlay up to date and restart the agent on it (config, prompts, workflows,
#       skills). No image pull.
# full  install the lastlight CLI pinned in the overlay's deploy.version, then run a full
#       `lastlight server update`: pull that release's images and recreate the stack.
#
# Both leave moving instance/ to `lastlight server update`, which checks the new overlay commit in
# a staged copy first and changes nothing if the check fails.
set -euo pipefail

MODE="${1:-${SSH_ORIGINAL_COMMAND:-fast}}"
# The working directory `lastlight server setup` created, and the overlay in it.
LASTLIGHT_DIR="${LASTLIGHT_DIR:-$HOME/lastlight}"
OVERLAY_DIR="${OVERLAY_DIR:-$LASTLIGHT_DIR/instance}"

export PATH="$HOME/.npm-global/bin:$PATH"
cd "$LASTLIGHT_DIR"

echo "== $(date -Is) deploy ($MODE) as $(id -un)"

case "$MODE" in
  full)
    # deploy.version pins the release. Read it from the commit being deployed, not the live
    # checkout, which `server update` only moves after checking it.
    git -C "$OVERLAY_DIR" fetch --quiet
    git -C "$OVERLAY_DIR" log -1 --format='deploying overlay %h %s' '@{upstream}'
    version=$(git -C "$OVERLAY_DIR" show '@{upstream}:config.yaml' | awk '
      /^deploy:/ { in_deploy = 1; next }
      in_deploy && /^[^[:space:]#]/ { in_deploy = 0 }
      in_deploy && $1 == "version:" { gsub(/["'\'']/, "", $2); print $2; exit }
    ')
    # Unset, main, latest or null track main, as `lastlight server update` reads
    # them (readCorePin): install the newest CLI release rather than pass the
    # sentinel to npm as a version.
    case "$(tr '[:upper:]' '[:lower:]' <<<"$version")" in
      "" | main | latest | null | "~")
        echo "deploy.version is unpinned; tracking main"
        version=latest
        ;;
    esac
    echo "installing lastlight@$version"
    npm install -g --prefix "$HOME/.npm-global" "lastlight@$version"
    exec lastlight server update --yes
    ;;
  fast)
    lastlight server update --no-core --no-build --yes
    exec lastlight server restart agent
    ;;
  *)
    echo "unknown mode: $MODE (fast|full)" >&2
    exit 2
    ;;
esac
