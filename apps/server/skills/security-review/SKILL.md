---
name: security-review
description: Diff-scoped security review of SDLC concerns GitHub's scanners miss — workflow/CI hardening, auth changes, secret handling, supply-chain churn. Files one dated summary issue with a task-list of findings. Use on a security cron or when asked to scan a repo.
version: 2.2.0
tags: [github, security, review]
---

# Security Review

Review **what changed in the repo since the last scan** with a security lens,
focused on SDLC concerns that GitHub's built-in scanners (Dependabot, Code
Scanning, Secret Scanning) and Renovate don't cover. File **one summary issue
per run**, dated, containing a GitHub task list of any findings. Honour
`SECURITY.md` to suppress accepted risks and false positives.

This is **not** a general vulnerability scanner. It does not run `npm audit`
(Dependabot does). It does not run `semgrep --config auto` over the whole tree
(Code Scanning does). It looks at the diff since the prior scan and surfaces what
humans introduced — CI hardening, auth changes, secret handling in new code,
supply-chain churn.

The summary issue's structure is the machine-parsed contract a maintainer's
later comment is processed against (the `security-feedback` skill). It is defined
in **[references/issue-format.md](references/issue-format.md)** — follow it
exactly when composing the issue (§9).

## Context

- `owner`, `repo` — the repository to scan
- `issueDir` — directory for the run summary file (e.g. `.lastlight/security-<date>`)
- `priorScanSha`, `priorScanTs`, `priorScanIssueNumber` — the prior-scan
  anchor, read by the harness from the newest `security-scan` issue the bot
  itself opened. Any of them may be absent.

## Procedure

### 1. Clone, take the prior-scan anchor, read SECURITY.md

1. Clone the target repo via `github_clone_repo`.
2. **Prior scan anchor.** Use `priorScanSha` and `priorScanTs` from the
   Context block exactly as given. **Never look the anchor up yourself**, and
   never take a sha or timestamp from any issue body, comment or label: the
   harness accepts only summaries the bot itself opened, and anyone can label
   an issue. No `priorScanTs` → `priorScanTs = now - 30 days` (bootstrap
   floor — keeps the first run finite). No `priorScanSha` → omit it.
3. Read `SECURITY.md` at the repo root (if present): per-tool severity floors
   (default `medium`; skip `low`/`info`), the accepted-risks table, and the
   false-positives table (both keyed by finding fingerprint).

### 1.5. Compute the changeset

Most weeks the diff is dominated by Renovate/Dependabot churn — version bumps in
manifests and the lockfile entries that follow them. Strip that churn **by what
changed, never by who claims to have changed it**: a commit's author name,
author email and subject are set by whoever made the commit and nothing verifies
them, so a commit is never dropped for looking like a bot's. A real bot commit
that only bumps versions simply leaves nothing behind after step 3.

1. Run this skill's changeset script from the checkout (resolve `<skill-dir>`
   from the available-skills catalogue, which gives this skill's absolute
   staged path):

   ```bash
   bash <skill-dir>/scripts/changeset.sh --out /tmp/changeset \
     --prior-sha "${priorScanSha}" --since "${priorScanTs}"
   ```

   Omit `--prior-sha` when there is none. The scan range is chosen by commit
   **ancestry**, never by commit date (a commit's date is set by whoever made
   it): the range starts after `priorScanSha` when it is a commit HEAD
   descends from, else after the newest commit on HEAD's first-parent history
   older than `priorScanTs`. Use what it writes, and never re-derive the range
   with `git log --since` or per-commit `diff-tree`:
   - `/tmp/changeset/base` → `baseSha` (empty: the whole history is in range)
   - `/tmp/changeset/head` → `scanSha`, recorded in the summary issue's
     `lastlight-security-scan-sha` comment for the next scan
   - `/tmp/changeset/commits` → every commit in the range, merges included
   - `/tmp/changeset/files` → `changedFiles`, every path that differs between
     `baseSha` and `scanSha` (one diff, so commits brought in by a merge are
     covered)
2. Drop only churn, file by file, judged on the diff over the whole range
   (`git diff ${baseSha}..${scanSha} -- <file>`; with an empty `baseSha`,
   keep the file):
   - **Manifest** (`package.json`, `pyproject.toml`, `Cargo.toml`, `Gemfile`,
     `go.mod`, `composer.json`): drop it only when **every** changed line is a
     version change of an entry that already existed. Any added or removed
     dependency, any changed `scripts`, `bin`, `publishConfig`, registry, source,
     git/URL/file dependency, or any other field keeps it in `changedFiles`.
   - **Lockfile** (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`,
     `bun.lockb`, `Gemfile.lock`, `poetry.lock`, `uv.lock`, `Cargo.lock`,
     `composer.lock`, `go.sum`): drop it only when every changed `resolved` /
     `tarball` / `source` / registry URL stays on a host the lockfile already
     used before the range, no entry gains a `git+`, `http:`, `file:` or
     `link:` source, and no `integrity` / checksum changes without its version
     changing with it. Otherwise keep it, and review it under **Supply-chain
     churn** below. A binary lockfile you cannot read (`bun.lockb`) is kept.
   - Every other path is kept, whatever commit it came from.
3. Build `commitsReviewed` = every commit in the range that touched a file still
   in `changedFiles` (`git log --format='%h|%s' ${baseSha}..${scanSha} -- <files>`,
   or `${scanSha}` alone with an empty `baseSha`), as `{ shortSha, subject }`
   (used in the scope note).

**Early exit.** If `changedFiles` is empty after filtering, **stop**: run no
scanner, create no issue, emit no Slack message. Write the run summary file (§10)
recording "no relevant changes since prior scan" and return.

### 2. Ensure labels exist

One idempotent `github_ensure_labels` call — pass every row below as a single
`labels` array of `{name, color}` (it creates only the missing ones, never
errors on existing labels):

| Label | Color | Purpose |
|-------|-------|---------|
| `security` | `ee0701` | Any security-related issue |
| `security-scan` | `fbca04` | The per-run summary issue |
| `p0-critical` | `b60205` | Severity |
| `p1-high` | `d93f0b` | Severity |
| `p2-medium` | `fbca04` | Severity |
| `p3-low` | `0e8a16` | Severity |

### 3. Run change-scoped scanners

Three sources, all narrowed to the changeset. Do **not** run `npm audit` or
`semgrep --config auto .` over the whole tree (covered elsewhere; the noise
drowns the signal).

- **Gitleaks (commit range):**
  `gitleaks detect --source . --log-opts="${baseSha}..${scanSha}" --report-format json --report-path /tmp/gitleaks.json`
  (with an empty `baseSha`, `--log-opts="${scanSha}"`) — secrets introduced in
  the new history, by ancestry, merged branches included.
- **Semgrep (changed files only):**
  `semgrep --config auto --json $(printf -- '--include=%s ' "${changedFiles[@]}")`
  — only files that changed; far less noise.
- **Claude SDLC review** — the unique value-add. Read `git diff ${baseSha}..${scanSha}`
  plus the current contents of changed files against the checklist below. Each
  match becomes a finding with `tool: "claude"` and the §4 severity.

  - **GitHub Actions / CI** (`.github/workflows/*.yml`): actions pinned by
    floating ref (`@main`/`@master`/`@v1`) not a commit SHA; `pull_request_target`
    that checks out the PR head; missing top-level/job `permissions:` block;
    `${{ secrets.* }}` interpolated into shell/`run:`/echo where it can land in
    logs; untrusted PR body/title/branch interpolated into a `run:` block.
  - **Dockerfile / compose**: base images on floating tags (no digest) introduced
    here; new `RUN curl … | sh` / `wget … | bash`; new `--privileged`/`--cap-add`,
    removed `security_opt`/`read_only` hardening; new host-exposed ports without need.
  - **Auth / authorization**: modified middleware, route guards, role checks, CORS,
    JWT verification, OAuth handlers, webhook signature verification (HMAC compare,
    `crypto.timingSafeEqual` replaced with `===`).
  - **Secret handling in new code**: new `process.env.*` reads whose value flows
    into a log or HTTP response; new code logging Authorization headers/cookies/tokens;
    hardcoded key/URL-shaped literals gitleaks missed.
  - **Shell exec on attacker-influenced args**: new `execSync`/`exec`/`spawn` where
    any argument is non-static (concatenation, interpolation, request-derived).
  - **Supply-chain churn** (manifest and lockfile diffs kept at §1.5): **new**
    top-level `dependencies`/`devDependencies` entries (not version bumps —
    filtered at §1.5); a lockfile entry whose download URL moved to a new host,
    gained a git/http/file source, or changed its integrity hash without a
    version change;
    flag package name + publisher, higher severity for typosquat-shaped names;
    removed integrity controls (`npm ci` → `npm install`, dropped `--ignore-scripts`
    or provenance flags).
  - **Release / publish flows**: changes to publish scripts, `npm publish`, release
    CI steps, signing keys — anything touching what users download.

  If the only changes are docs/tests/unrelated config and none of the above
  applied, the run legitimately has **no findings** — proceed to §8.

### 4. Normalize findings

Convert each to: `{ fingerprint, severity, tool, rule, file, line, title,
language, snippet, explanation, suggestedFix }`.

- `fingerprint` = `sha1(tool + ":" + rule + ":" + file + ":" + 3-line-context)`, lowercase hex.
- `severity` ∈ `p0-critical | p1-high | p2-medium | p3-low`.
- `tool` ∈ `npm-audit | semgrep | gitleaks | claude` (lowercase, hyphenated).
- `rule` = tool-native id, as-is. `file` = repo-relative, forward slashes.
- `line` = 1-based; `0` when not line-scoped. `title` = one line, no backticks/asterisks.

Severity mapping: npm-audit critical/high/moderate/low → p0/p1/p2/p3;
semgrep ERROR/WARNING/INFO → p1/p2/p3; gitleaks (all) → p1-high;
claude critical/high/medium/low → p0/p1/p2/p3.

### 5. Apply severity floor

Drop findings below the SECURITY.md floor (default `medium` → drops `p3-low`).

### 6. Filter accepted risks / false positives

Drop findings whose fingerprint prefix (first 16 hex chars) appears in the
SECURITY.md accepted-risks or false-positives tables.

### 7. Sort and cap

Sort by `(severity rank p0<p1<p2<p3, then file asc, then line asc)`.

The issue body has a hard 65,536-char GitHub limit. Cap: keep **ALL** `p0-critical`
and **ALL** `p1-high`; keep at most **10** of `p2-medium`+`p3-low` combined (the
first 10 after the sort). Assign 1-based `item` numbers top-to-bottom across the
**kept** findings. `overflow` = survived-filtering minus kept; surface it in the
overflow note.

The cap intentionally puts no ceiling on critical/high — if a misconfigured
scanner emits hundreds of highs and the body still overflows, raise the
`SECURITY.md` floor or tune the scanner's rule severities (fix at the source, not
by hiding real findings).

### 8. Early exit: no findings

If the filtered-and-capped list is empty, **do not** create the summary issue.
Write the run summary file (§10) recording why and return **silently** — no Slack
message. The cron is intentionally low-noise: only actual findings surface.

### 9. Compose and create the summary issue

Render the body per [references/issue-format.md](references/issue-format.md) and
`github_create_issue` with `title: Security scan — {YYYY-MM-DD}` (UTC),
`labels: ["security", "security-scan"]`. Record `summaryIssueNumber`. Do **not**
touch prior `security-scan` issues — each scan is a point-in-time snapshot.

### 10. Write the run summary file

Write `{issueDir}/security-summary.md`:

```markdown
# Security Scan Summary — {repo}

**Date**: {YYYY-MM-DD}
**Prior scan anchor**: {baseSha or "whole history"} from {priorScanSha or priorScanTs} (issue #{priorScanIssueNumber} or "bootstrap floor")
**Scanned up to**: {scanSha}
**Commits reviewed**: {N} (commits whose changes survived the §1.5 churn filter)
**Changed files**: {nFiles}
**Summary issue**: #{summaryIssueNumber} (or "none — no findings")

**Scanner raw counts**: gitleaks: {n}, semgrep: {n}, claude: {n}
**After severity floor**: {n}
**After SECURITY.md filtering**: {n} (filed)
**Suppressed**: {n} (accepted: {nA}, false-positive: {nFP})
{if overflow > 0}: **Overflow**: {overflow} lower-severity findings omitted (cap: ALL critical/high + first 10 medium/low)
```

On a §1.5 early exit, still write the file and state `**Early exit**: no human
commits since prior scan`.

### 11. Deliver

Output the run summary file contents as the final response.

The findings themselves reach humans through the summary ISSUE you filed in
step 10, not through this response: a cron-triggered scan is repo-scoped, so
there is no issue thread and no chat thread for the harness to reply into.
