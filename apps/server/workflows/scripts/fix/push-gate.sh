#!/bin/sh
# fix · the fix loop's push gate (`fix_iter_<n>_check`, pr-fix and dependabot-ci-fix).
#
# What it does: runs the agent's own gate, `.git/lastlight-verify.sh`, in the
# checkout (cwd). The loop stops when it exits 0.
#
# Inputs (env): none.
# Inputs (files, relative to cwd = the checkout):
#   .git/lastlight-verify.sh  the gate the fix agent wrote (absent = RED)
#
# Output contract: the gate's own stdout and exit code. No gate script prints
# one `no .git/lastlight-verify.sh …` line and exits 1. Writes nothing.
if [ -f .git/lastlight-verify.sh ]; then bash .git/lastlight-verify.sh; else echo 'no .git/lastlight-verify.sh — gate=skipped, treated as RED'; exit 1; fi
