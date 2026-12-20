import type { V1Container } from "@kubernetes/client-node";
import { HOST_GIT_SAFE_ARGS } from "../host-git.js";

export interface CloneSpec {
  owner: string;
  repo: string;
  branch: string;
  cwd: string; // workspace mount root; repo checkout lands at <cwd>/<repo>
  runAsUser: number;
  /**
   * PR base branch. When set (and distinct from `branch`), the script fetches it
   * and deepens both refs to a shared merge-base so `git diff origin/<base>...HEAD`
   * works — on the fresh clone, the reuse-refresh path AND the same-run preserve
   * path (where the ref would otherwise be frozen for the whole run). Skipped for
   * a `recreateFromBase` run.
   */
  baseBranch?: string;
  /**
   * Owning workflow run id, stamped into a `<cwd>/.lastlight-run` marker so a
   * reused PVC can tell "next phase of the same run" (preserve the checkout —
   * the architect's plan.md survives) from "a fresh run reusing this PR's dir"
   * (refresh to the new head). Undefined ⇒ always preserve (the safe direction).
   */
  runId?: string;
  /**
   * Recreate the checkout from the default branch on a different-run reuse
   * instead of refreshing the (possibly stale) feature branch: discard the
   * leftover checkout and re-clone the default, cutting `branch` locally off it
   * (issue #153, `build`). A same-run reuse still preserves.
   */
  recreateFromBase?: boolean;
  /**
   * Fetch the head from this ref instead of `branch` — `refs/pull/<N>/head` for
   * a fork PR, whose head branch is not on origin. A fresh clone then checks it
   * out as `branch` and has NO default-branch fallback: that fallback is what
   * reviewed `main` under a fork PR's branch name.
   */
  headFetchRef?: string;
}

// A fixed script — untrusted values (owner/repo/branch/cwd/base/runId) arrive as
// positional args ($1..$8), NEVER interpolated into shell text, so a branch name
// containing shell metacharacters cannot break out. `--` before the URL/dir
// positionals blocks flag-smuggling on a value starting with `-`.
//
// Existing checkout (reused PVC): compare the `.lastlight-run` marker to decide.
// Same run (or no run id) → preserve, exactly as before. A different run → refresh
// the head (fetch + reset --hard + `clean -fdx -e node_modules`, keeping the deps
// tree warm) or, for a recreate-from-base run, discard and re-clone the default.
// The head refresh is best-effort: a failed fetch preserves the existing checkout
// rather than leaving a half-reset tree (mirrors the host `refreshExistingClone`).
// `ensure_base` fetches + deepens `origin/<base>` for the three-dot PR diff, and
// runs on EVERY path — fresh clone, different-run refresh, AND the same-run
// preserve above (mirrors the host `ensureBaseAvailable`). The preserve path
// needs it because `origin/<base>` is otherwise frozen for the whole run and a
// later fix phase merges a base tens of minutes stale.
//
// `reset_scratch` is this backend's half of `resetVerifyScript` /
// `resetPrNotesJournal` (`engine/executors/shared.ts`), which the host backends
// call from `prePopulateWorkspace`. The harness has no filesystem access to the
// PVC, so the init container is the only place that can do it. Same rule: every
// path that starts a NEW run clears both, and the same-run preserve path does
// not. Purely about a stale gate surviving between attempts — both files live
// under `.git/`, which git never walks, so neither can be committed into the PR
// on this backend or any other. `git clean -fdx` cannot reach them either,
// which is why this runs after the refresh rather than relying on it.
/**
 * Every `git` in the script is this shell function: the binary with
 * {@link HOST_GIT_SAFE_ARGS} (hooks and fsmonitor off, no `ext::`, no credential
 * helpers, no submodule recursion, no signing) — the same prefix host git runs
 * with, because a reused PVC checkout's `.git/` was written by an agent.
 */
function safeGitFunction(): string {
  for (const a of HOST_GIT_SAFE_ARGS) {
    if (a.includes("'")) throw new Error(`HOST_GIT_SAFE_ARGS entry can't be single-quoted: ${a}`);
  }
  return `git() { command git ${HOST_GIT_SAFE_ARGS.map((a) => `'${a}'`).join(" ")} "$@"; }`;
}

// A reused checkout's git directory, the shell half of `sanitizeAgentGitDir`
// (`sandbox/host-git.ts`), run before any git touches it:
// - `gitdir_trusted` refuses a layout host git refuses: the checkout or `.git`
//   a symlink or not a directory, a symlinked config / objects / refs / hooks /
//   info, a config that is a directory, `commondir`, object alternates, a
//   `HEAD` / `index` / `packed-refs` / `shallow` that is not a regular,
//   singly-linked file, a symlink or special file anywhere under `refs/` or
//   `objects/`. The checkout is then discarded and cloned again.
// - `sanitize_gitdir` rebuilds `.git/config` from a template (core basics,
//   origin pinned to the plain GitHub URL, the plain `+refs/heads/<b>:
//   refs/remotes/origin/<b>` refspecs it had, the head branch's clone-style
//   tracking), empties `.git/hooks`, drops `.git/info/attributes`, and deletes
//   the index and operation state (merge / rebase / cherry-pick files,
//   `sequencer/`, locks) as host git's sanitizer does. The old
//   config is read with `git config -f`, which never follows `include.*`, and
//   only when it is a regular file (a FIFO would block the read).
const SANITIZE_FUNCTIONS = [
  "gitdir_trusted() {",
  '  gd="$repo_dir/.git"',
  '  [ ! -L "$repo_dir" ] && [ -d "$repo_dir" ] && [ ! -L "$gd" ] && [ -d "$gd" ] || return 1',
  '  for p in config objects refs hooks info; do [ ! -L "$gd/$p" ] || return 1; done',
  '  [ ! -d "$gd/config" ] || return 1',
  '  for p in commondir objects/info/alternates objects/info/http-alternates; do',
  '    if [ -e "$gd/$p" ] || [ -L "$gd/$p" ]; then return 1; fi',
  "  done",
  // Files git reads in place: regular and singly linked, or absent.
  '  for p in HEAD index packed-refs shallow; do',
  '    if [ -L "$gd/$p" ]; then return 1; fi',
  '    if [ -e "$gd/$p" ]; then',
  '      [ -f "$gd/$p" ] || return 1',
  '      [ -z "$(find "$gd/$p" -prune -links +1)" ] || return 1',
  "    fi",
  "  done",
  // Git creates locks, refs and loose objects inside refs/ and objects/.
  '  [ -z "$(find "$gd/refs" "$gd/objects" ! -type d ! -type f -print 2>/dev/null | head -n 1)" ] || return 1',
  "  return 0",
  "}",
  "safe_refspec() {",
  '  case "$1" in *[!A-Za-z0-9._/*:+-]*|*..*|*//*) return 1;; esac',
  '  s="${1#+}"; src="${s%%:*}"; dst="${s#*:}"',
  '  case "$src" in refs/heads/?*) ;; *) return 1;; esac',
  '  [ "$dst" = "refs/remotes/origin/${src#refs/heads/}" ]',
  "}",
  "sanitize_gitdir() {",
  '  gd="$repo_dir/.git"; new="$gd/config.lastlight-new"; old=""',
  '  [ -f "$gd/config" ] && old="$gd/config"',
  '  rm -rf "$new"',
  '  git config -f "$new" core.repositoryformatversion 0',
  '  git config -f "$new" core.filemode true',
  '  git config -f "$new" core.bare false',
  '  git config -f "$new" core.logallrefupdates true',
  '  git config -f "$new" remote.origin.url "$url"',
  '  if [ -n "$old" ]; then git config -f "$old" --get-all remote.origin.fetch 2>/dev/null || true; fi \\',
  '    | while IFS= read -r spec; do',
  '      if safe_refspec "$spec"; then git config -f "$new" --add remote.origin.fetch "$spec"; fi',
  "    done",
  '  merge=""',
  '  if [ -n "$old" ]; then merge="$(git config -f "$old" --get "branch.$branch.merge" 2>/dev/null || true)"; fi',
  '  if [ "$merge" = "refs/heads/$branch" ]; then',
  '    git config -f "$new" "branch.$branch.remote" origin || true',
  '    git config -f "$new" "branch.$branch.merge" "$merge" || true',
  "  fi",
  '  mv -f "$new" "$gd/config"',
  '  rm -rf "$gd/hooks"; mkdir "$gd/hooks"',
  '  rm -f "$gd/info/attributes" 2>/dev/null || true',
  // The index and operation state are the agent's: a checkout or reset would
  // unlink index entries by name. The refresh's `checkout -f` builds a fresh
  // index from FETCH_HEAD; the preserve path rebuilds it from HEAD.
  '  rm -f "$gd/index"',
  '  for p in CHERRY_PICK_HEAD REVERT_HEAD REBASE_HEAD AUTO_MERGE MERGE_HEAD MERGE_MSG MERGE_MODE MERGE_RR SQUASH_MSG \\',
  '    sequencer rebase-merge rebase-apply "$gd"/sharedindex.* "$gd"/BISECT_* "$gd"/*.lock; do',
  '    case "$p" in /*) q="$p";; *) q="$gd/$p";; esac',
  '    if [ -d "$q" ] && [ ! -L "$q" ]; then chmod -R u+rwx "$q" 2>/dev/null || true; fi',
  '    rm -rf "$q" || true',
  "  done",
  "}",
];

const CLONE_SCRIPT = [
  "set -eu",
  safeGitFunction(),
  'owner="$1"; repo="$2"; branch="$3"; ws="$4"; base="$5"; run_id="$6"; recreate="$7"; fetch_ref="${8:-}"',
  // Where the head is FETCHED from: the branch, or a fork PR's pull ref.
  'head_src="${fetch_ref:-$branch}"',
  'repo_dir="$ws/$repo"',
  'marker="$ws/.lastlight-run"',
  'url="https://github.com/$owner/$repo.git"',
  ...SANITIZE_FUNCTIONS,
  "reset_scratch() {",
  '  rm -f "$repo_dir/.git/lastlight-verify.sh" "$repo_dir/.git/lastlight-notes" || true',
  "}",
  "ensure_base() {",
  '  [ -n "$base" ] && [ "$base" != "$branch" ] && [ -z "$recreate" ] || return 0',
  '  dest="+refs/heads/$base:refs/remotes/origin/$base"',
  // Put the base into `remote.origin.fetch`, so the ref materialized below is
  // also REFRESHABLE by a plain `git fetch origin <base>` — the fix prompt's own
  // step 1. `--depth` implies `--single-branch`, so the configured refspec covers
  // the head branch only; git's opportunistic remote-tracking update then skips
  // `<base>` and the agent's fetch writes FETCH_HEAD and nothing else, leaving
  // the very next `git merge origin/<base>` on the stale ref. `set-branches
  // --add` does not dedupe and `ensure_base` runs once per phase, so read the
  // configured refspecs first. Best-effort — a second line of defence, not the
  // mechanism (the explicit `dest` refspec below is).
  '  git -C "$repo_dir" config --get-all remote.origin.fetch 2>/dev/null | grep -qxF "$dest" \\',
  '    || git -C "$repo_dir" remote set-branches --add -- origin "$base" || true',
  // Always fetch with an EXPLICIT `--depth`: a bare fetch into a shallow
  // repository has awkward depth semantics and can deepen much further than
  // intended.
  "  for depth in 50 500; do",
  '    git -C "$repo_dir" fetch --depth "$depth" -- "$url" "$dest" || true',
  '    git -C "$repo_dir" fetch --depth "$depth" -- "$url" "$head_src" || true',
  '    git -C "$repo_dir" merge-base "origin/$base" HEAD >/dev/null 2>&1 && return 0',
  "  done",
  '  git -C "$repo_dir" fetch --unshallow -- "$url" "$dest" || true',
  '  git -C "$repo_dir" fetch --unshallow -- "$url" "$head_src" || true',
  "  return 0",
  "}",
  // The marker sits on the agent-writable PVC, so whatever is at that path is
  // the agent's: it is replaced (unlinked, then written), never written
  // through — a FIFO there would block the write, a link would aim it.
  'stamp() { [ -n "$run_id" ] || return 0; rm -f "$marker" 2>/dev/null || true; printf %s "$run_id" > "$marker" 2>/dev/null || true; }',
  // Read only a regular, non-link file (a FIFO is never opened, so it cannot
  // hang the init), at most 129 bytes, and only a run-id-shaped value;
  // anything else reads as "no marker" (a different run: refresh). No sandbox
  // container runs while the init does, so nothing swaps it between the check
  // and the read.
  "read_marker() {",
  '  [ -f "$marker" ] && [ ! -L "$marker" ] || return 0',
  '  v="$(head -c 129 < "$marker" 2>/dev/null || true)"',
  '  [ "${#v}" -le 128 ] || return 0',
  '  case "$v" in ""|*[!A-Za-z0-9._:-]*) return 0;; esac',
  '  printf %s "$v"',
  "}",
  // An agent has had this checkout: refuse a tampered git directory (re-clone)
  // and sanitize a plain one, before ANY git runs on it — the same-run preserve
  // path included, since `ensure_base` fetches with the run's credentials.
  'if { [ -e "$repo_dir/.git" ] || [ -L "$repo_dir/.git" ] || [ -L "$repo_dir" ]; } && ! gitdir_trusted; then',
  '  echo "[clone] untrusted git directory layout — discarding checkout"',
  '  rm -rf "$repo_dir"',
  "fi",
  'if [ -d "$repo_dir/.git" ]; then',
  "  sanitize_gitdir",
  '  last_run="$(read_marker)"',
  '  if [ -z "$run_id" ] || [ "$last_run" = "$run_id" ]; then',
  // Preserve the checkout — but NOT the base ref. `origin/<base>` was fetched
  // when this run's FIRST phase provisioned, and the fix phase merges it minutes
  // later; on a repo taking several dependency bumps a day the merge lands a base
  // that is already superseded, leaving the PR `dirty` and therefore un-buildable
  // by GitHub (no merge ref → no `pull_request` workflows at all, so
  // `checksState` then reads green off whatever commit-status app is left).
  // `ensure_base` writes remote-tracking refs only — never HEAD, the index or the
  // working tree — so it cannot disturb the uncommitted scratch this path exists
  // to keep, and it is deliberately NOT paired with `reset_scratch` for the same
  // reason the host isn't: this is not a new run.
  '    git -C "$repo_dir" read-tree HEAD 2>/dev/null || true',
  "    ensure_base",
  '    echo "[clone] existing checkout (same run) — preserving; refreshed origin/$base"; exit 0',
  "  fi",
  '  if [ -z "$recreate" ]; then',
  // Before the fetch, not after it: a failed refresh takes the `else` branch
  // below and preserves the checkout, and that is exactly the case that must
  // not inherit a superseded diagnosis's gate (mirrors the host, which calls
  // the two resets outside `refreshExistingClone`'s try/catch).
  "    reset_scratch",
  '    if git -C "$repo_dir" fetch --depth 50 -- "$url" "$head_src" \\',
  '      && git -C "$repo_dir" checkout -f -B "$branch" FETCH_HEAD \\',
  '      && git -C "$repo_dir" reset --hard FETCH_HEAD \\',
  '      && git -C "$repo_dir" clean -fdx -e node_modules; then',
  '      git -C "$repo_dir" remote set-url origin "$url" || true',
  "      ensure_base; stamp",
  '      echo "[clone] refreshed reused workspace -> $branch"',
  // A fork PR's preserved checkout cannot be trusted to be the PR head: a
  // pre-fix PVC holds the default branch under the PR's name. Discard it and
  // fail rather than review it.
  '    elif [ -n "$fetch_ref" ]; then',
  '      echo "[clone] refresh fetch of $fetch_ref failed — discarding checkout"',
  '      rm -rf "$repo_dir"; exit 1',
  "    else",
  '      echo "[clone] refresh fetch failed — preserving existing checkout"',
  "    fi",
  "    exit 0",
  "  fi",
  '  echo "[clone] recreate-from-base — discarding stale checkout"',
  '  rm -rf "$repo_dir"',
  "fi",
  'if [ -n "$recreate" ]; then',
  '  git clone --depth 50 -- "$url" "$repo_dir"',
  '  git -C "$repo_dir" checkout -B "$branch"',
  '  git -C "$repo_dir" remote set-url origin "$url"',
  'elif [ -n "$fetch_ref" ]; then',
  // No fallback: a failed pull-ref fetch fails the init container rather than
  // leaving the default branch checked out under the PR's branch name. The
  // clone is removed too — `set -e` alone would leave it on the PVC, and the
  // retry's reuse path would then find a `.git` and keep it.
  '  if ! { git clone --depth 50 -- "$url" "$repo_dir" \\',
  '    && git -C "$repo_dir" fetch --depth 50 -- "$url" "$fetch_ref" \\',
  '    && git -C "$repo_dir" checkout -B "$branch" FETCH_HEAD; }; then',
  '    echo "[clone] fetch of $fetch_ref failed — discarding the default-branch clone"',
  '    rm -rf "$repo_dir"; exit 1',
  "  fi",
  '  git -C "$repo_dir" remote set-url origin "$url"',
  'elif git clone --branch "$branch" --depth 50 -- "$url" "$repo_dir"; then',
  '  git -C "$repo_dir" remote set-url origin "$url"',
  "else",
  '  echo "[clone] branch not on remote — cloning default and cutting $branch"',
  '  git clone --depth 50 -- "$url" "$repo_dir"',
  '  git -C "$repo_dir" checkout -B "$branch"',
  '  git -C "$repo_dir" remote set-url origin "$url"',
  "fi",
  // A no-op after a fresh clone — kept so "every path that starts a new run
  // clears the scratch files" holds on this backend too, without a reader
  // having to work out which paths can have inherited one.
  "reset_scratch",
  "ensure_base",
  "stamp",
].join("\n");

/**
 * Minimal clone init (locked decision #2): clone the branch shallow-ish; if the
 * branch isn't on the remote yet (build-style first run), clone the default
 * branch and cut the branch locally.
 *
 * Reuse (a per-(repo,PR) PVC already holds a checkout) is marker-gated, mirroring
 * the host `prePopulateWorkspace`: the same run preserves the checkout (a later
 * phase reads what an earlier one wrote), a different run refreshes the head
 * (`git fetch` + `reset --hard` + `clean -fdx -e node_modules`) or, for a
 * recreate-from-base run, re-clones the default branch. For PR-diff workflows the
 * base branch is fetched + deepened to a shared merge-base on EVERY path — fresh
 * clone, different-run refresh and same-run preserve — so
 * `git diff origin/<base>...HEAD` resolves against a base that is current as of
 * THIS phase, not as of the run's first one.
 *
 * Every new-run path also clears the harness's two scratch files
 * (`.git/lastlight-verify.sh`, `.git/lastlight-notes`) — this backend's half of
 * `resetVerifyScript` / `resetPrNotesJournal`, which the harness cannot do
 * itself because it has no filesystem access to the PVC.
 *
 * Auth is the github.com-scoped `http.extraheader` delivered as `GIT_CONFIG_*`
 * env from the creds Secret (agentGitIdentityEnv) — no token in any URL.
 *
 * owner/repo/branch/cwd/base/runId are NOT validated upstream (branch is the PR
 * head ref, attacker-named for external pr-review/pr-fix PRs) — so they're passed
 * as positional args to a fixed script rather than interpolated into shell text.
 * `sh -c CLONE_SCRIPT sh <owner> <repo> <branch> <cwd> <base> <runId> <recreate> <fetchRef>`
 * binds argv to `$1`..`$8` at exec time, immune to quote-breaking regardless of
 * characters.
 */
export function buildCloneInitContainer(image: string, spec: CloneSpec): V1Container {
  return {
    name: "clone",
    image,
    command: ["sh", "-c", CLONE_SCRIPT],
    args: [
      "sh",
      spec.owner,
      spec.repo,
      spec.branch,
      spec.cwd,
      spec.baseBranch ?? "",
      spec.runId ?? "",
      spec.recreateFromBase ? "1" : "",
      spec.headFetchRef ?? "",
    ],
    workingDir: spec.cwd,
    // Populated in the pod builder to share the creds Secret (GIT_CONFIG_* extraheader).
    envFrom: [],
    volumeMounts: [{ name: "workspace", mountPath: spec.cwd }],
    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
  };
}
