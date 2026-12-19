# lastlight-evals — agent orientation

This file orients an agent working in this repo: how to use it (commands +
common tasks below) and the *why* — the seams and invariants to preserve when
changing the harness. The full human-facing reference lives in `README.md`.

This is a **standalone package** that depends on `lastlight` (npm). It used to
live inside the core repo at `lastlight/evals`; it now consumes core through the
public `lastlight/evals` barrel. Source is under `src/`; the shipped sample
`datasets/` and `models.json` sit at the package root.

## What this is, in one line

A CLI that runs Last Light's real workflows against a mocked GitHub for a set of
models and prints a deterministic, model-comparison scorecard. `run.ts` is the
entry; the subcommands are `run`, `init`, `add-case`, and `serve`.

## Related: the `lastlight-evals` skill (keep in sync)

The user-facing **agent skill** that teaches people to drive this CLI lives in
the **same monorepo** — the `lastlight` plugin, at
`plugins/lastlight/skills/lastlight-evals/SKILL.md` (+ its
`references/`). It documents this CLI's surface: the `run` / `init` / `add-case`
/ `serve` subcommands and their flags, defined here in `src/run.ts` (the `USAGE`
block), `src/init.ts` (the `init` flags), and `src/add-case.ts` (the `add-case`
flags + the PR/issue authoring flow, also in `references/authoring-from-pr.md`).

**When you change that surface — add/rename/remove a subcommand, flag, default,
or example — update the skill in the same change** so it doesn't drift. A
checked-in Claude Code hook (`.claude/hooks/check-cli-skill.sh`, wired in
`.claude/settings.json`) reminds you whenever `src/run.ts` or `src/init.ts` is
edited; it resolves the skill at the monorepo root by default (four levels up
from the hook), overridable with `LASTLIGHT_CORE_DIR`.

A sibling **`lastlight-evals-loop`** skill (same plugin dir) drives the
score-improvement loop *on top of* this CLI — it consumes `scorecard.json`, the
repo-context injection seam (below), `scripts/mine-failures.ts` (the read-only
TRAIN-only failure-signature miner — its diagnosis input) and `scripts/diff-runs.ts`
(the read-only two-run F1 diff + keep/revert verdict, now with an opt-in
`--symmetric` gate + a machine-readable `REGRESSED(train)/REGRESSED(heldout)` line).
It adds no CLI subcommands, but it relies on those two scripts, the
`--no-inject-context` flag and the `repo-context/` / `context/<id>/` convention, so
keep those in sync with it too. The loop's method (mine → propose a few candidates →
keep the best under a blind held-out gate) follows *Self-Harness*
(arXiv:2606.09498); see the skill's `references/approach.md`.

## Commands

```bash
npm install            # installs lastlight (core) + agentic-pi
npm run build          # build:harness only (tsc → dist/, bin: dist/run.js)
npm run build:all      # build:harness + build:dashboard (Vite → dashboard/dist)
npm test               # vitest — the AI-free mechanism.test.ts only
npm run typecheck      # tsc --noEmit (harness) + dashboard tsc --noEmit
npm run dev:dashboard  # Vite HMR for the SPA; proxies /api + /data to a running `serve` (port 4319)

# Dev (tsx, no build):
npx tsx src/run.ts run triage          # one tier
npx tsx src/run.ts run --compare       # cross-vendor (key-gated, see models.json)
npx tsx src/run.ts serve               # browse past runs in the dashboard
npx tsx src/run.ts init /tmp/my-evals  # scaffold an overlay+evals repo
npx tsx src/run.ts add-case --pr <url> --dry-run   # author a code-fix case from a real PR

# Installed:
lastlight-evals run [tier...] [--model X] [--runs N] [--overlay DIR] [--datasets DIR]
lastlight-evals run [tier...] --mode config [--overlay DIR ...] [--model X]  # per-step config run type
lastlight-evals add-case --pr <url> | --issue <url> [--datasets DIR | --overlay DIR]  # author a case from GitHub
lastlight-evals serve [--port N]       # dashboard over ./eval-results
```

**Two run types (the comparison axis), set by `--mode`:**
- `models` (default) — compare models, each FORCED across every workflow step
  (`--model`/`--compare` select the set). → `eval-results/<tier>[-compare]/`.
- `config` (`--mode config`) — run a deployment's REAL per-step model config:
  `models`/`variants` from `--overlay`'s `config.yaml`, merged over core's
  `config/default.yaml` (via `src/config.ts`) and threaded to
  `runDurableWorkflow` exactly as prod (`ctx.models` + the config view's
  `models`/`variants`) so core picks the model per step. The arm is the config/overlay (repeat `--overlay` for
  side-by-side; `--model` overrides a config's `default`). →
  `eval-results/<tier>-config/` (own trend line). `examples/overlay/` is a
  ready-to-run sample. Both types share ALL downstream machinery (work-list →
  scorecard → dashboard); they differ only in model selection per step, keyed on
  the arm label (`InstanceResult.model`). A run with no model flags in a TTY asks
  which type.

The dashboard is a separate Vite app under `dashboard/` (its own `package.json`).
`npm run build:all` builds it and `dashboard/dist` ships in the package, so an
installed CLI serves the SPA with no Vite at runtime. Under turbo (CI, publish)
the dashboard is its own `build` task and `lastlight-evals#build` depends on it
(`turbo.json`): `build` here is the harness only, because when it also ran the
dashboard's Vite build, turbo ran that build twice at once and CI failed with
"Found another Vite build process for this project".

Needs a provider key (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `FIREWORKS_API_KEY`
/ `OPENROUTER_API_KEY`) in env or a cwd `.env`. Each run lands in its OWN folder
→ `./eval-results/<tiers>/<runId>/` (`scorecard.json` + `predictions.jsonl`;
`runId` = `<timestamp>-<git-sha>`), so runs accumulate instead of overwriting.
**The report is a JSON-driven SPA, not generated HTML** — the harness only ever
writes `scorecard.json` (atomically, live-updated during a run). `run` starts a
tiny local server (`src/serve.ts`) and opens `http://localhost:PORT` deep-linked
at the run; `lastlight-evals serve` re-opens that dashboard to browse every past
run (overview = runs newest-first + per-model trend sparklines, per-run = the
model-comparison scorecard + per-instance rows). The dashboard SPA lives in
`dashboard/` (Vite + React + Tailwind/daisyUI + TanStack Query) and ships
prebuilt as `dashboard/dist`. The runner exits non-zero ONLY on harness error —
a weak model scoring badly is the measurement.

## Release dance

`lastlight-evals` is published to npm. Publishing is **gated on a GitHub
Release** (`.github/workflows/publish.yml` triggers on `release: published`), so
a bare tag push never publishes on its own — cutting the Release is the
deliberate trigger. The CI workflow re-runs typecheck + test + build before
`npm publish --provenance`, but run the gate locally first so a broken release
never reaches the Release step:

Before cutting a release, confirm the `lastlight-evals` skill (in the `lastlight`
plugin — see "Related: the `lastlight-evals` skill" above) still matches the
shipped CLI; the published surface and its skill docs should ship together.

```bash
# 0. On main, clean tree, in sync with origin. Gate locally:
npm run typecheck && npm test && npm run build:all

# 1. Bump version in package.json + package-lock.json (no git tag/commit yet).
#    patch = refactor/fix, minor = new user-facing capability, major = break.
npm version patch --no-git-tag-version

# 2. Commit + signed annotated tag (tag.gpgsign is on — the tag is SSH-signed).
git add package.json package-lock.json
git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z"

# 3. Push main + the tag together.
git push origin main --follow-tags

# 4. Cut the GitHub Release on that tag — THIS is what publishes to npm.
gh release create vX.Y.Z --verify-tag --title "vX.Y.Z" --notes "…"

# 5. Watch the publish run; confirm npm has the new version.
gh run list --workflow publish.yml --limit 1
npm view lastlight-evals version
```

The release commit is conventionally just the two version-file lines
(`chore(release): vX.Y.Z`); land the actual change in its own commit first.

## Where things live

| File | Role |
|---|---|
| `src/run.ts` | CLI entry + subcommand dispatch (`run` / `init` / `add-case` / `serve`); work-list, git-source cache prefetch, parallelism, live JSON writes, auto-serve. |
| `src/run-instance.ts` | Runs ONE instance through the real workflow (the only file importing `lastlight/evals`). |
| `src/bootstrap.ts` | `bootstrapAssets()` — wires core's asset roots. MUST run before any workflow access. |
| `src/discovery.ts` | Multi-root tier discovery (`tier.json` → `defaultWorkflow`). |
| `src/init.ts` | `init` — scaffold + `gh repo create` an overlay+evals repo. |
| `src/add-case.ts` | `add-case` — author an instance from a real GitHub PR/issue (`gh`+`git`: base/head SHAs, `test_patch`, red→green verdicts). |
| `lastlight-shared/test-support` (`packages/shared/src/test-support/fake-github.ts`) | In-process fake GitHub REST API, shared with core's e2e harness (seeds fixtures, records mutations) **plus** the non-REST `fetchRepoConfigTree` seam for a repo's `.lastlight/`. |
| `src/repo-config.ts` | Per-repo config layer (#180): reads a case's fixture tree and drives core's OWN resolver over it. The one file with deep `lastlight-core/dist/...` imports — see below. |
| `src/pr-context.ts` | PR state machine (#251/#252): builds the `PrState` snapshot a case seeds and hands it to core's OWN `renderContext`. The head is the case's real `pr.head_commit` (`caseHeadSha`; the `e7a1d09` placeholder only when the case names no real head). A seed may set the re-review fields (`last_bot_review`, `bot_review_at_head`, `paths_since_last_bot_review`, `pr_diff_unchanged_since_last_review`, `review_ledger` — coerced by core's `coerceLedger`); `snapshot: true` also projects `prState` (chained cases only). Same shape as `repo-config.ts` — the harness supplies what core normally reads from live GitHub, core does the projection. No second copy of it here. |
| `src/rereview.ts` / `src/rereview-node.ts` | **Chained re-review cases** (issue #429, a case's `rounds`). `rereview.ts` is node-free (the dashboard bundles it): `planRounds` (the case contract — validated, `null` for a one-round case), the per-round counts (`dispositionCounts`, `deltaCounts`, `ledgerCounts`, `coverageSummary`, `goldMatchedOf`) and the roll-ups (`rollupRereview` → `InstanceResult.rereview`, `summarizeRereview` → the dashboard's per-arm panel). `rereview-node.ts` is the Node half: the round's run-scratch readers (`scratchLedger` / `scratchCoverage`; each round is its own named durable run), `carryForward` (round k+1's `pr_state` from round k's posted review, local git and its run scratch via core's `deriveReviewLedger`), the mtime-based artifact freshness check for the reused workspace, the fake's `outdatedResolver`, and the `units` ORACLE (`cutUnits` / `UnitsOracle`: code-facts `all` + `units --prior` in a throwaway worktree, no model) plus `judgeComments` (code-facts' `anchorDelta` per posted comment — the late-discovery test). |
| `scripts/rereview-delta-replay.ts` | **The $0 re-review replay** (issue #429): given a checkout, a base and ordered round heads, cuts units at each head (`UnitsOracle`), deltas each against the previous round (new / changed / affected / unchanged; prints the unchanged units), and — with `--comments <json>` / `--comment <round>:<path>:<line>[-<end>]` — judges each real comment with `anchorDelta` (`unchanged` = a late discovery). `--json` writes the result, `--keep <dir>` keeps the per-round facts/units. Never fetches; the checkout must hold every head. |
| `src/phase-replay-context.ts` | `run-context.json` — the `priorDiscussion` / `priorLedger` / `headSha` a pr-review run's `select` was rendered with, written beside the run's `pr-review/` artifact dir, read back by `micro-select` through `promptContext(inst, readStoredRunContext(artifacts))` so a replay of a RE-review is told what the run was told. Runs recorded before it existed read `{}` and render as before. |
| `src/seed.ts` / `src/grade.ts` / `src/metrics.ts` | Workspace seeding (vendored fixture, git-source `base_commit` checkout, OR pr-review PR-head checkout — all from the `./.eval-cache/` mirror) / grading (execution TAP, behavioral, + `gradeReview` judge) / token-cost roll-up. |
| `src/judge.ts` | One-shot LLM client for `gradeReview` (pr-review only) — direct provider `fetch`, temp 0. `EVAL_JUDGE_MODEL` overrides `defaultJudgeModel()`. `complete()` is the same call returning token usage too (site review's summary arm). |
| `scripts/import-martian.ts` | Import Martian's Code Review Bench offline set (50 PRs) into the `pr-review` tier (`gh`+`git`: resolves base/head, pins SHAs). |
| `scripts/mine-failures.ts` | Read-only TRAIN-only failure-signature miner — clusters `review.falseNegatives`/`falsePositives` into ranked recall/precision signatures (the evidence bundle) for the `lastlight-evals-loop` skill's diagnose step. |
| `scripts/diff-runs.ts` | Read-only two-scorecard F1 diff (per-case + arm delta) + train/held-out keep/revert verdict (opt-in `--symmetric` non-regressive gate; split-partitioned `REGRESSED(...)` line) — the measurement step of the `lastlight-evals-loop` skill. Also prints the MICRO section (micro-recall / SNR / paired McNemar) and refuses a verdict when the two runs graded different case sets. |
| `scripts/facts-anchors.ts` | Builds `datasets/pr-review/anchors.json` — the **frozen, versioned** deterministic anchor labels (tokenizer `v1`) that give the code-facts evidence-coverage metric its denominator. No model anywhere. Freeze the labels, not the tokenizer: the artifact stamps `tokenizer`, so a better tokenizer ships as `v2` rather than rewriting past numbers. Carries a hand-audit block (seed + verdicts) that is the metric's error bar. Never commits gold text — `instances.json` is gitignored for a reason. |
| `scripts/facts-obligations.ts` | Read-only, $0: the **seeder's own funnel** — of the gold a human wrote, how much did an OBLIGATION ever name, and where did the rest fall out (`named` → `minted` → `kept` → `rendered` → `discharged`). Picks up where `facts-anchors`/`facts-evidence` stop: those score the ENVELOPE, this scores what the seeder then did with it. Replays the shipped `seed` over the preserved `facts.json` in `~/lastlight-run-artifacts/` (seed is a pure function of the envelope, so an old capture scores today's seeder); `--mint` passes the D2 arms through, `--as-run` scores the run's own document and enables `discharged`. Scores at FILE level with an optional line window — coarser than `facts-evidence`'s entity bar, so never mix the two in one table, and every number is a ceiling. |
| `scripts/deletion-risk.ts` | Read-only, $0: **what the `falsify` phase DELETED, and whether any of it could have been gold.** Until probes shipped nothing could be lost — the conservation floor (`lastlight-facts findings --repair`) restored every dropped hypothesis at `internal`. It deliberately does NOT restore a drop whose `refutedBy` names a transcript that EXISTS, so a backed drop is a permanent loss by design, and that is the one path by which this pipeline can now lose a real defect. Joins `findings.json`'s `dropped[]` → the hypothesis rows (`<family>-NNN`, POSITIONAL, same ingest rules as `review-pipeline-stats.ts`) → the case's gold, and prints the deleted claims and anchors in full — **the text is the primary output; the counts are secondary**. Reads the run-dir artifacts (`results[].pipelineArtifactRel`) and the older `--archive` layout. Three traps it encodes. (1) **The gold coincidence is a file-level CEILING**, exactly as in `facts-obligations.ts` — naming a gold's file is not being the finding that would have matched it — and the inverse is equally wrong: zero coincidences is not safety. Only `--vs <run…>` (found by the comparator, missed here, ∩ "a deletion named that file", over `goldHits`/`internalGoldHits`) is evidence, and it is still circumstantial. (2) A drop citing a transcript that is NOT on disk is a **floor bug** and prints as an alarm, never as a statistic — but `refutedBy` is written in TWO vocabularies (`probes/x.txt` and `.lastlight/pr-review/probes/x.txt`, same pipeline, same day), so both are resolved and the mixed vocabulary is reported; reading only one form alarmed on three legitimately-backed drops. (3) LD6 — a case with no artifacts or no gold is named as unmeasured and EXCLUDED, and "nothing measured" exits non-zero rather than printing "0 deletions". Ends on a quotable headline safety line that states plainly when the answer is zero. `--window N` / `--full`. |
| `scripts/anchor-forensics.ts` | Read-only, $0: **why an `off-diff` demotion happened**. The (since removed) `say-gap` counted the demotions; this splits all 54 of them in the archive into the WP6a cascade's four distinct failure modes — `a/no-excerpt`, `b/not-verbatim`, `c/outside-hunk`, `d/path-off-diff` — because a fix aimed at the wrong one buys nothing. Three traps it encodes. (1) **The archive carries no diff** (it predates lever f1's staged diff — the script checks and says so), so the diff is RECONSTRUCTED with `git diff -U3 base...head` against a local mirror (`.eval-cache/repos/`) using `facts.json`'s `baseSha`/`headSha`; `facts.json`'s own `hunks` are deliberately NOT used as the commentable set, because they are changed-line spans while `commentableOf` also admits the ±3 CONTEXT lines, so scoring (c) off facts over-reports "outside the hunk". No mirror ⇒ it REFUSES rather than degrade a four-way split into a two-way one. (2) The cascade is a **replica** of `review-poster.ts` (the barrel does not export it and deep `lastlight-core/dist/...` paths are banned) and will drift — the `?/hunk-hit` bucket is the alarm, and any count above zero there invalidates every other row. (3) The facts-vs-reconstruction cross-check must exclude `status: "deleted"` files: `parseDiffFiles` drops a `+++ /dev/null` on purpose, so five deleted files in the 1641 PR read as drift otherwise. `--instances` adds the gold-matching subset; `--quotes N` / `--by-case`. |
| `scripts/unit-survey-replay.ts` (+ `src/unit-survey-replay.ts`) | The per-unit survey's evals (`docs/plans/pr-review-units-sites.md` → "Evals") over preserved pr-review fixtures, on a COPY of each task dir. Re-runs the CURRENT workspace `lastlight-facts` (`all --stage-diff` → `seed` with the fixture's own contract/mint/max-obligations → `units`), after writing `spec-obligations.json` from core's `buildSpecObligations` over the instance's PR body + closed issues + git changed files (checked verbatim against the agent spec branch's recorded prompt). **Stage 1, $0**: which gold lines some unit SHOWS (code-facts' `requestLineTags`; a gold with no file is `unlocatable` — kept in the total, out of the locatable denominator), units, request/shared-prefix chars, truncation. **Stage 2** (drop `--no-model`): core's `runUnitSurvey` — the runner the `survey-units` phase wraps — with NO cache, then `units-ingest`, then units' AND the fixture's agent hypotheses scored by the same instrument (`gradeInternalRecall` + `microGoldRepeat`/`microGoldVote`, rows projected by the shared `rowsAsJudgeFindings`). Agent survey wall/$ come from the fixture's `survey_branch_*` result lines. Writes `eval-results/unit-survey/` under cwd — run it from the evals workspace, not the monorepo. The report is LIVE: written at start (`status: "running"`, the `planned` case list), rewritten ATOMICALLY (`writeReportAtomic`: temp + rename, so a poll never sees a torn file) after every case and by an independent unref'd 15 s heartbeat ticker (a stage-2 case outlasts the 90 s staleness bar), then finalised `done` — or `failed` with `error` if the run itself throws; kept raw unit replies go to `eval-results/unit-survey/responses/`, which is never a report → the dashboard's `/api/unit-survey`. |
| `scripts/seed-fixtures.ts` | **Builds pr-review fixtures from scratch, no agent run, $0** — for the replay scripts when no preserved run exists (the Martian held-out set). Per instance: `seedWorkspacePrReview` (the harness's own clone + head checkout + offline origin, task id = `run-instance`'s) into `<out>/<instance_id>/sandboxes/<task>/<repo>/`, no persona file by default (the replays compose it from core's agent-context and pass it as text, as a real run does; `--agents-md` still copies an older run's `AGENTS.md` in for a byte-pinned replay), and two STUBS — `facts.json` (baseSha/headSha) and `obligations.json` (contract/minting + a `maxObligations` stamp, which `seedArgsOf` reads first because there is no seed transcript) — which is all `unit-survey-replay` reads before regenerating facts → seed → spec → units. Defaults are the v7 arms' seed flags (`--contract minimal --mint all-in-diff,registrations --max-obligations 40`). **Never fetches**: it checks the mirror (`--cache` root, else `LASTLIGHT_EVALS_CACHE`, else `./.eval-cache`) holds both SHAs first and refuses a miss unless `--allow-fetch` — for Martian point `--cache` at the pinned `~/work/lastlight-evals/.eval-cache` (a fresh upstream is 173 gold, not 137). Idempotent (complete fixtures skip, `--force` rebuilds); `--only` takes short or full ids. A stub fixture has no hypotheses: run `unit-survey-replay --keep` over it and assemble the kept task dirs into `<arm>/<instance_id>/sandboxes/<task>/` for `micro-site-review` / `micro-falsify` / `cluster-screen`. `--anchors <anchors.json> --anchored-out <file>` also writes a copy of `--instances` with each anchored gold's `file`/`line` projected from its FIRST `anchoredLines` entry (Martian gold carries no location) — DERIVED from a lexical anchor, never commit it. |
| `scripts/micro-falsify.ts` | **Replays the `falsify` phase** over preserved pr-review fixtures — the workflow's own `probe-plan` → `falsify` gate loop on a scratch copy of each fixture. Reports the plan (owed / selected / deferred, and which GOLD-matched rows made the cut), a verdict per selected row, the gate's verdict, **gold rows refuted** (a backed refutation is a permanent deletion), and wall / turns / output tokens / $. Knobs: `--max-probes` (default 8, `none` = no cap), `--model`, `--thinking`, `--prompt`, `--rounds`, `--install-policy`. **`--plan sites:<k>`** swaps the selection for code-facts' `planProbeSites` (top k sites by support + the rows probe-plan owes that no site holds, as single-row sites) and runs ONE falsify session per site (`--site-concurrency`, default 4), each on its own scratch copy with that site's `plan.md`/`plan.json` — core's prompt and gate unmodified, the site header in `plan.md` asking for a `claim` label per row; the sites' verdicts and probe files are merged and the gate runs once over the union. Per-site outcomes (verdicts, claims, cost, session) land on `falsify.sites[]`. `--audit` stops after the plan: $0 beyond the cached gold map — pass `--judge-model` explicitly when no provider key is in env, since the gold cache is keyed on the judge. Writes `eval-results/phase-replay/` → `#/phase-replay`. |
| `scripts/micro-site-review.ts` | **Replays a per-SITE investigator** (the "site review" experiment, `docs/plans/pr-review-units-sites.md`): hypothesis rows are only a volume signal. `clusterSites` (±`--window` 20, `--voters unit` with the fixture's `units.json` so split siblings collapse, `--max-span` 60, test-file sites ranked last like the pipeline, or `--tests skip|mix` for the older plans) picks the top `--top-sites` (5) sites; each gets ONE agentic session (Haiku default, falsify's static command policy: no installs, no suite) on its own scratch copy, reading `renderSiteBrief` + code-facts' `renderSiteAssignment` (site id, output file, `none` bar) at `.lastlight/pr-review/sites/<site-id>.md` — kept on disk AND attached to the end of the prompt the way the `site-review` fan-out's `context_file` attaches it — and writing FINDINGS (≤3, each with a required `importance` must-fix/worth-mentioning/nit, or one `none` line) to `sites/<site-id>.findings.jsonl` — never per-row verdicts, and no row is deleted. Prompt: core's slot-generic `workflows/prompts/review-site.md`, the same one pr-review's `site-review` fan-out runs under `review.analysis.reviewEngine: sites`. `--leads none|subjects|summary` (default `none` — arm A won the hand grading) = arm A (brief only) / arm B (deduplicated `evidence.subject` leads) / arm C (the site's rows MERGED into at most min(8, max(2, ⌈rows/2⌉)) concerns, never filtered: one non-agentic call per site, `--summary-model` default Haiku, prompt core's `workflows/prompts/review-site-summary.md`, validated + cached by `src/site-summary.ts`; a finding's `leads` then cite concern numbers and the gate bounds them by the concern count). `--summaries-only` stops after the summary calls (cents): an audit-like report carrying each site's concerns, uncovered rows, fallback and summary $/tokens, shown in the dashboard's per-site list. The gate is `checkSiteFindings` — a `none` line must be EARNED: a `checked` list of `noneChecksRequired(rows)` probed suspicions (1 on a ≤ 3-row site, else 2; the brief's assignment section states it — there is no `{{noneChecks}}` variable any more), each with a transcript echoing its command, at least one an EXECUTION by falsify's `isReadOnlyCommand` (grep/cat/`sed -n`/facts queries are reads; `node`, differential `git show`/`git diff` execute; echo-only counts as neither) — and **unlike core's `generic_loop` round 2's prompt carries round 1's gaps** (`runGateLoop`'s `promptForRound`); `gapsByRound` per site. Findings are judged against the case gold with the gold map's own judge (`gradeInternalRecall` × 3 + `microGoldVote`) → gold stated + precision (matched ÷ findings); `--no-judge` skips it. `--audit` = selection only ($0 beyond the cached gold map): sites, rows, voters, leads, skipped test rows, gold-mapped rows inside the selected sites, and the pooled coverage. Report kind `site-review` → `#/phase-replay`. |
| `scripts/micro-select.ts` | **Replays pr-review's `select` phase** (the sites engine's selection pass) so the selection MODEL can be compared on identical input. Input is eval RUN dirs whose cases kept their artifacts (`scorecard.json` → `results[].pipelineArtifactRel` → `…/pr-review/sites/`) plus `--checkouts`, a root of seeded head checkouts (`<root>/<instance_id>/sandboxes/<task>/<repo>/`, e.g. `seed-fixtures.ts`' Martian output). Per case on a scratch copy: the artifacts laid in at `.lastlight/pr-review/` (the run's `selected.json` + `findings.json` removed), `sites --merge` in-process (`writeSiteMerge` + `renderSiteMerge` = the `merge` phase's output → `{{phaseOutputs.siteMerge}}`), core's `review-select.md` as one agent session under the phase's own command policy and core's `generic_loop` (same prompt each round, `--rounds` 2, gated by `checkSelection` = `sites --check-select`), then `finalizeSiteFindings` (`sites --finalize`) → the findings.json `post-review` reads. `--recorded` skips the model and finalizes the run's OWN `selected.json` — the arm that ran, same instrument, judge cost only (an `audit` report). Per case (`PhaseReplayCase.select`): pooled → items (merges), the must-fix/worth-mentioning/nit mix, posted vs recorded, fallback (gate failed → one item per finding), gate, wall/turns/$; and (unless `--no-judge`) gold POSTED and gold ANYWHERE (`gradeInternalRecall` × `--gold-votes` + `microGoldVote`) plus posted precision. `select` cannot drop a finding, so gold-anywhere should not move between arms — when it does, that is judge noise and the arm's error bar. Loads the cwd `.env` itself. Writes a phase-replay report of kind `select` → `#/phase-replay`. A model pi-ai's registry does not know yet (e.g. `claude-sonnet-5-5` on its release day) is added via a scratch `PI_CODING_AGENT_DIR` holding a `models.json` entry under the built-in provider — agentic-pi loads it; don't write the user's global `~/.pi/agent`. |
| `src/site-review.ts` | Re-exports the site investigator's output contract + gate from `lastlight-code-facts` (`packages/code-facts/src/site-review.ts`, the same code pr-review's `site-review` branches run as `lastlight-facts sites --check`): `checkSiteFindings({prDir, repo, siteId, leadCount?, siteRows?, requireImportance?})` (file exists; every line parses; one `none` line with a `reason` or 1–3 findings; `path` a real file inside the checkout and `line` within it; `strength` ∈ reproduced/corroborated/read; `importance` when required; lead numbers in range; reproduced/corroborated need a transcript whose first line echoes `command`, via `transcriptRecordsCommand` — falsify's rule, not a copy). Keeps only the replay-only pieces: `renderGateFeedback` (the round-2 section) and `findingsAsJudgeFindings` (title + mechanism + consequence, `path:line`). The report shape lives in the node-free `phase-replay.ts`. |
| `src/site-summary.ts` | Arm C of the site review: `siteSummaryRows` (id, family, anchor line, claim, and the evidence record's `subject`/`consequence`/`cannot_distinguish`), `maxConcernsFor` (the per-site cap), `validateSiteSummary` (the reply parses; within the cap; every cited id is a site row, cited once; each concern's `specific` row is one of its rows. There is NO discard bucket — v1's `noise` swallowed 4 of 11 gold — so rows cited nowhere are REPAIRED into a synthetic "Other suspicions (unmerged)" concern and counted as `uncovered`), `summariseSite` (one call via `judge.ts`'s `complete`, a malformed reply retries once WITH its rejection — at temperature 0 a bare retry returns the same reply — then `fallback` to arm B's subject leads; raw replies cached under `eval-results/phase-replay/.summary-cache/` keyed on sha256(model + prompt + rows JSON), so repeats and arms pay once) and `siteBriefFor` (the brief + the gate's lead-number bound for each `--leads` mode; arm C prints each concern's `specific` row's `subject` verbatim, so a broad merge keeps the exact mechanism). Summary $ is the replies' cost whether cached or not, so a site's cost is the method's cost, not this run's spend. |
| `scripts/cluster-screen.ts` | Read-only, $0: **does site clustering replace admission?** Clusters each fixture's hypothesis rows with `lastlight-code-facts`' `clusterSites` (the module the pipeline would run: anchor path + line within ±w, single linkage, across families unless `--by-family`) — never claim text — and reports rows → clusters, **gold collisions** (two gold in one cluster, the only way clustering itself loses recall) and where each gold's cluster ranks against the gold a `top:<n>` admission kept. `--order support|severity` are the model-derived orders; `lines`/`lines-local`/`lines-mid`/`extent`/`callers`/`untouched-callers`/`random` are the NULL models (no model output: changed lines and references from `facts.json`, units from `units.json`; seeded-shuffle modes average 200 shuffles), `--order all` prints the table. `--voters unit` counts distinct voters (a row's `unitId`, split siblings collapsed to `splitOf`) instead of rows, with `--tiebreak random|rows` — the echo check; the voter key is local to the screen, not in `clusterSites`. Reads fixtures + the cached gold map from a `micro-adjudicate --audit` report (default: the newest `*-adjudicate-audit-top:*.json`), so it spends nothing. Results and the design it screens: `docs/plans/pr-review-units-sites.md`. |
| `src/phase-replay.ts` | The phase-replay report contract (`eval-results/phase-replay/*.json`; kinds `falsify`, `site-review`, `select`) + totals (`phaseReplayTotals`) + live status (`phaseReplayStatus`, = `unitSurveyStatus`) + the index summary (`summarisePhaseReplay`). **Node-free**, so the fs scan and the browser share one definition. Absent is not zero: an audit has no cost/wall/verdicts rather than a free run, and gold counts over an unjudged gold map are `null` (n/a). |
| `src/phase-replay-node.ts` | The Node half of the phase-replay scripts: fixture discovery, the gold→hypothesis-row map (judged once per fixture, 3 votes, cached under `eval-results/phase-replay/.gold-cache/` so two arms over one fixture read the same map), the agent run (the persona goes in as `run({ agentContext })`, composed through the barrel's `loadAgentContext` exactly as core's run hands it over — `replayAgentContext`; a fixture that still carries a written workspace `AGENTS.md` loads that file through Pi's walk and gets none; `runGateLoop` mirrors core's `generic_loop`: same prompt each round, gate between rounds, no feedback injected — except `micro-site-review`, which passes `promptForRound` to append the gate's gaps), and the live report writer (atomic rename; written at start, after every case, and on a 15 s heartbeat). |
| `src/labels.ts` | **Human grades** for review findings — the label contract (`FindingLabel`: real yes/no/unsure × importance must-fix/worth-mentioning/nit, optional gold link `{instanceId, index}`, note, timestamp, and the graded finding text), the **key rule** (`labelKey`: hash of the PR = instance id minus `-r<N>`, the path, a line bucket `round(line/7)`, and lowercased whitespace-collapsed title + mechanism — deliberately tight; `similarLabelled` offers graded neighbours on the same PR+path within 10 lines as a one-click copy instead of loosening the key), `validateLabelInput`, `foldLabels` (last write per key wins, `real: null` clears), `dedupFindings` and `gradedMetrics` (per report label: findings, graded, real, real-important, human precision = real ÷ graded, gold-linked). **Node-free** — the dashboard imports it. |
| `src/labels-node.ts` | The fs half: `buildFindings` (→ `/api/findings`) scans `eval-results/phase-replay/*.json` for `site-review` reports, joins each finding's full text from the `findings.jsonl` saved beside its site's session log (the report keeps only the title), reads a ±8-line excerpt from the case's fixture checkout and the case gold (full text from `<workspace>/evals/datasets/pr-review/instances.json` when readable); a finding whose text cannot be read is counted `unreadable`, not listed. `appendLabel` appends to `eval-results/labels/findings.jsonl`. |
| `scripts/phase-turns.ts` | Read-only, $0: **how many turns did a phase spend, and how many were shell.** Counts `tool_use` blocks in the `NN-<phase>.jsonl` transcripts a run already wrote, joined to the scorecard's `costUsd`/`durationMs`. Built for [#399](https://github.com/nearform/lastlight/issues/399), whose success criterion is bash calls and assistant turns per adjudication — the issue says both are "already recorded per phase" and they are **not**: `phases[]` carries money and time and nothing about turn shape, so the baseline (137 bash calls over 8 adjudications, max 30) was first obtained by hand. Two traps it encodes: the instance id contains `__` itself, so splitting a session dir on the first `__` labels every row `prreview` while the totals stay right; and `full.jsonl` is the concatenation of the numbered per-phase files, so counting it doubles everything. Prints the run's `--concurrency` beside the table and refuses to let the `sec` column be compared across runs that disagree on it. `--phase <substring>`; several run dirs give the before/after. |
| `scripts/band.ts` | Read-only headless repeat band — the CLI path to `varianceRollup`/`bandVerdict` (union + intersection recall existed only in the dashboard before). Takes the arm's scorecards/run dirs EXPLICITLY (the mapping is an input, never inferred: the preserved 2026-08-22 runs carry no `meta.repeat`/`meta.overlay`, so any heuristic groups the baseline in with the candidates) and prints the per-repeat points, mean/min/max + band (null below 2 repeats), union/intersection recall, the per-gold hit matrix and the untraced cases by name. `--vs` adds a second arm and a `bandVerdict`. |
| `scripts/backfill-pipeline.ts` | Back-fills `review.pipeline` onto a scorecard measured before the producer existed, from a PRESERVED workspace (`~/lastlight-run-artifacts/<run>/<instance>/pr-review/` — no `.lastlight` level, hence `readPipelineArtifacts`). The mechanism half is deterministic and free; **internal recall spends** (one MATCH judge call per case, `gradeInternalRecall`). Read-only unless `--write` (atomic), prints a cost estimate, refuses above `--max-spend` (default $1), refuses to write on any published-number drift, and a non-TTY without `--yes` is a REFUSAL — this script spends on plain invocation, so `rescore.ts`'s "no TTY = consent" rule would let a pipe buy judge calls. **`--no-judge` refreshes the FREE half only** (see below). |
| `scripts/audit-internal-pairs.ts` | One MATCH call per resolved target (~$0.01 each) — prints, per gold, WHICH finding the internal judge credited, with its tier and confidence. The tool that distinguishes "withheld defect claim" from "posted but uncredited", and the one that caught the judge **transposing golds** on 2026-09-21 (it gave a case-normalisation gold to a null-handling verification report, and the case-normalisation FINDING to a different gold — matching on subject matter, not on the claim). Takes any mix of three layouts and works out which: a `pr-review` dir, an ARCHIVE run (`<dir>/<instance>/pr-review`), or an EVAL RUN — for which it reads `results[].pipelineArtifactRel` out of `scorecard.json` rather than reconstructing the path, because a run already wrote down where it put its artifacts and one run dir can hold several arms and repeats (each is audited and labelled with its arm). A dir matching no layout prints the paths it tried, because "no artifacts" and "wrong layout" used to read identically. **`--dry-run` resolves and prices the work without spending** — the siblings that spend all estimate first; this one used to buy on plain invocation. |
| `scripts/rescore.ts` | Read-only (unless `--write`) offline re-score: back-fills micro-recall / SNR / the attention boundaries onto an EXISTING scorecard with no model spend, and refuses to write if a published number changed. Plus `--repeat-judge N` — the ONE mode that spends (2 judge calls per case per repeat): it re-runs the judge N times over the stored review text + gold and reports the spread, separating GRADER noise from pipeline noise. Never runs by default, prints its cost estimate first, and refuses `--write` (a re-judge measures the grader, it does not correct the run). |
| `src/review-metrics.ts` | The recall-first metrics — micro-aggregation, SNR, the detection floor + exact McNemar, the attention boundaries, per-family attribution. Pure arithmetic over stored fields, which is what makes the back-fill possible. |
| `src/report.ts` | Scorecard roll-up + JSON/JSONL artifacts + `buildIndex` (filesystem → the SPA's `/api/index`) + `buildMicroIndex` (→ `/api/micro`) + `buildUnitSurveyIndex` (→ `/api/unit-survey`: regular top-level `*.json` files only, so the `responses/` dir and torn/in-flight or non-report JSON are skipped) + `buildPhaseReplayIndex` (→ `/api/phase-replay`, the same scan over `eval-results/phase-replay/`, so `rows/` and `.gold-cache/` never list). |
| `src/unit-survey-index.ts` | The unit-survey index entry + the per-case derivations the dashboard renders (`summariseUnitSurveyReport`, `modelTotals`, `oneSidedGold`) + the live status (`unitSurveyStatus`: running / done / failed / stale — stale is `running` with a heartbeat older than `MICRO_STALE_HEARTBEAT_MS`; a report with no `status` predates live writes and is done — and `unitSurveyElapsedMs`). Totals on a running report are over the cases done so far. **Node-free** (report types imported type-only from `unit-survey-replay.ts`), so the scan and the browser share one definition. Stage-2 totals are RECOMPUTED from the cases rather than copied from `aggregate.model`, because the script sums an agent `costUsd: 0` for a fixture that recorded no `survey_branch_*` lines — here that side is `null` (n/a), as is credited gold on an unjudged side and every model field on a stage-1 report. |
| `src/micro-survey.ts` | The micro-survey report contract (`eval-results/micro-survey/*.json`) + its arithmetic. **Node-free**, like `review-metrics.ts`, so the fs scan and the browser share one definition. The headline is `microFireRate` — the fraction of repeats that asked for at least one probe — because per-repeat `needsProbePct` is **bimodal** (a repeat marks ~5 rows or none), so it is a Bernoulli trial in continuous clothing and a mean over it describes no run that ever happened. Beside it, `microRange` is the ONLY other aggregate offered: a band of survey repeats is a min–max range, never a mean or an SD. Below `MICRO_RANKABLE_REPEATS` (8) completed repeats a fire rate is shown but labelled unrankable. An entry always carries the baseline beside the replay values, because a `needsProbePct` without its comparator says nothing. The script now rewrites its report after EVERY repeat, so a report is read live: `microStatus` folds `live` + `heartbeat` into running / interrupted / complete (stale past `MICRO_STALE_HEARTBEAT_MS` = 90 s), and it lives here rather than in the dashboard so the index and the UI cannot disagree about whether a run died. `withMicroEntryDefaults` degrades an index computed (or baked by `scripts/build-site.ts`) before those fields existed. Latency (`durationSec`/`turns`/`toolCalls` per repeat) is reported the same way — the points, a min–max range and a TOTAL wall clock via `microSeries`, never a mean — with two rules: an unrecorded value stays `null` (an untimed repeat is not a 0 s one), and every arm-level aggregate carries `MICRO_LATENCY_CAVEAT`, because runs are routinely launched several at a time on one host and nothing in the report records whether they overlapped. Cost, fire rate and severity are unaffected by that contention; wall clock is. |
| `src/serve.ts` | Tiny dependency-free server: `/api/index` (fs scan), `/api/micro` (micro-survey reports), `/api/unit-survey` (unit-survey replay reports), `/api/phase-replay` (micro-falsify / micro-site-review reports), `GET /api/findings` + `POST /api/labels` (human grading, `src/labels*.ts`), `/data/*` (raw artifacts), the SPA + fallback. |
| `dashboard/` | The JSON-driven dashboard SPA (Vite + React + Tailwind/daisyUI + TanStack Query); ships prebuilt as `dashboard/dist`. |
| `.claude/hooks/check-cli-skill.sh` | PostToolUse hook: nudges a skill review when `run.ts`/`init.ts` (the CLI surface) change. |
| `datasets/<tier>/` | Shipped sample tiers (`instances.json` + `tier.json` [+ `repos/` `tests/` `context/<id>/` `lastlight/<id>/`]). |
| `models.json` | Default + compare model registry. |

## Human grades

Gold is incomplete and the judge mis-matches, so flagged findings are also
graded by hand in the dashboard's `#/grade` page: REAL? × IMPORTANCE, an
optional "same as gold N" and a note. Labels append to
`eval-results/labels/findings.jsonl` (last line per key wins; each line carries
the finding text, so it stays auditable) and are keyed by PR + path + line
bucket + normalised text (`src/labels.ts`), so the same finding from another
arm or repeat reuses its grade — but only verbatim-equal text shares a key;
reworded near-duplicates are offered as "similar, graded" for a one-click
copy. Arms read on `gradedMetrics` (human precision, real-important), shown
per arm on the grade page and per report on the phase-replay page. Only
`site-review` findings feed it today; falsify / adjudicate / posted-review
findings would be further collectors producing `RawFinding`s. Never write test
labels into a real workspace's `eval-results/labels/`.

**Machine proposals.** A grader model may append proposals to
`eval-results/labels/proposals-<grader>.jsonl` (`{key, real, importance, gold,
reason, grader, gradedAt}`; last write per (grader, key) wins, torn lines
skipped — `parseProposalLines`/`foldProposals`/`readProposals`). They ride on
each finding as `proposals[]` and feed ONLY `agreementMetrics` (per grader over
findings with both a human label and a proposal: n, exact real agreement,
Cohen's kappa on real, importance + gold agreement where both say real = yes,
human × grader confusion; `/api/findings` → `agreement`). They are never a
label and never reach `gradedMetrics`; accepting one in the UI POSTs it as the
human's own label.

## Common tasks

- **Run a subset:** `EVAL_INSTANCE=<id[,id2]> lastlight-evals run <tier>` (same as
  `--instance`) filters by **exact** `instance_id` (comma-separated for several) —
  NOT a substring, so pass the full id (e.g. `prreview__discourse-graphite-6`);
  `--model haiku` (fuzzy) picks one model; `--runs 3` repeats each CASE (worst-case
  verdict, mean metrics).
- **Never report one arm as a number — `--repeats N`, and for arm RANKINGS use
  `--repeats 4` or more.** Three *identical* runs of
  one pr-review arm measured micro-recall 0.320 / 0.080 / 0.200 (union 0.440,
  intersection 0.040), and `diff-runs` returned KEEP on one and REVERT on the other
  two *from one configuration*. The 2026-08-25 twelve-arm ladder made the floor
  concrete: at 2 repeats the repeat-to-repeat |ΔF1| reached 0.308 on one arm and
  exceeded the gap between most adjacent arms, so every ranking below the top arm
  was noise. Two repeats can smoke-test an arm; they cannot order two arms. `--repeats N` re-runs the whole ARM N times,
  sequentially by default (`--repeat-concurrency N` overlaps up to N repeats —
  see "Parallelism"), as N **sibling** run dirs — each a normal run tagged
  `meta.repeat = {group, index, of}` (`group` = the first repeat's `runId`), which
  `varianceRollup` (`review-metrics.ts`) folds into a band with union/intersection
  recall — read it with `npx tsx scripts/band.ts <run> <run> <run>` (pass the runs
  explicitly; nothing infers which runs are one arm) or in the dashboard's repeat
  view. Repeats are siblings and never nested because `indexTier`/`buildIndex`
  and `clean.ts` all walk exactly two levels. It implies `--keep-workspace` (when
  repeats disagree the question is always *which* evidence each produced) and
  `--no-open` (a finished run holds its dashboard server open forever — a repeat
  loop would leak one per repeat), printing the standalone `serve` command once
  instead. Distinct from `--runs`, which folds a case's trials into one worst-case
  result and destroys the per-trial hit vectors a band is computed from. Pair it
  with `scripts/rescore.ts --repeat-judge N` for the grader's own band: a
  candidate's Δ has to clear both.
- **Run provenance (what the run actually was).** Every scorecard now stamps the
  invocation beside the numbers, flat on `meta` alongside `gitSha`/`core` (grouped
  as the `RunProvenance` type, which `RunMeta` extends) — `overlay`/`overlays`,
  `datasets`, `sandbox`, `fBeta`, `judgeWithDiff`, `injectContext`, `keepWorkspace`,
  `instances`, `limit`, `repeats`, `judgeModel`, the resolved `factsBin` + its
  `toolchain` stamp, `harness` (version + root), and raw `argv` (an overlapped
  band additionally stamps `meta.repeat.concurrency` — see "Parallelism").
  `meta` used to
  record model/gitSha/core but not
  the overlay, so a `models` run recorded its `review.analysis.enabled` policy
  nowhere at all; a globally-installed harness once ran the *baseline* while
  reporting itself as the pipeline arm and nothing in the artifact could contradict
  it. Every field is optional — absent means "not recorded", never "off".
- **Re-read the mechanism metrics after the reader changes — `backfill-pipeline
  --no-judge`.** `review.pipeline` has two halves that age differently. The
  mechanism half is a pure function of the artifacts on disk, so it goes stale the
  moment `readPipelineArtifacts` (`src/review-pipeline-stats.ts`) learns something
  — on 2026-08-23 it learned that a clean discharge needs `failureScenario`
  PRESENT and explicitly `null`, and that citations resolve through the canonical
  `<family>-NNN` identity, which moved `cleanDischarges` on five preserved runs
  (37→0 across the 16 minimal-era instances; 30→23 on one full-contract repeat).
  The judge half (`internalMatched`, `inlineMatched`, per-family
  `matched`/`internalMatched`) cost real money and **cannot be recomputed from a
  scorecard at all** — `withInternalRecall` needs the judge's `goldToFinding`
  reply, which nothing stores. So `--no-judge` re-reads the artifacts, rewrites
  only the mechanism fields, and CARRIES the judged ones
  (`mergePreservedJudgement`). Zero model calls, so no estimate and no
  confirmation; a run with no stored internal recall never gains a fabricated one,
  a stored `internalUngraded` survives, and the write is refused if the judged
  half moved at all (`judgedHalf`) as well as on the usual published-number drift.
  Re-running the full back-fill instead would re-buy every MATCH call to reach the
  same answers.
- **Verifying the harness/UI (not a model):** when running an eval just to check
  the plumbing or dashboard works, pick the **cheapest, fastest** model available
  (e.g. `--model haiku`, or the cheapest entry in `models.json`) and the smallest
  scope (`EVAL_INSTANCE=<exact-id>` and/or one tier). Model quality isn't what
  you're testing — don't burn time/cost on a strong model for a smoke run.
- **Add a triage case:** append a `SweBenchInstance` to
  `datasets/triage/instances.json` (`instance_id`, `issue`, `triage_gold`,
  `expect_github`). See README "Add a case". Or scaffold from a real resolved
  issue: `lastlight-evals add-case --issue <url>` — pulls content + applied labels
  (via the issue events API, with who applied each) + reviewer comments, seeds the
  issue WITHOUT its triage labels, and sets `expect_github.labels_added` /
  `issue_closed`; you assign `triage_gold` (category/state) per the deployment's
  taxonomy.
- **Add a code-fix case (vendored):** `datasets/code-fix/instances.json` +
  `repos/<id>/` (fixture @ base) + `tests/<id>/` (held-out tests).
- **Add a code-fix case from a real PR (git-source):**
  `lastlight-evals add-case --pr <url>` (`src/add-case.ts`) extracts `repo`,
  `base_commit` (merge-base of base & head), `head_commit`, the `test_patch` (the
  PR's test diff), and auto-detects `FAIL_TO_PASS`/`PASS_TO_PASS` by running the
  tests at base (red) vs head (green). No `repos/<id>/` is written — at run time
  `seedWorkspaceFromGit` clones the repo into the gitignored repo-local
  `./.eval-cache/` and checks out `base_commit`. `--dry-run` prints the instance
  for the skill/agent to refine; `--no-validate` skips running the repo's tests.
  Suite mode (no TAP names ⇒ graded on the test command's exit code) covers
  non-`node --test` runners via `test_cmd`/`setup_cmd`.
- **Give a case a committed `.lastlight/` (issue #180):** drop the tree at
  `datasets/<tier>/lastlight/<instance_id>/` — `lastlight.yml`,
  `workflows/prompts/*.md`, `skills/<name>/SKILL.md`, `agent-context/*.md`, laid
  out exactly as the repo commits it. No instance field, no flag. Files the
  bounds reject (a `workflows/*.yaml`, an out-of-bounds key, a symlink) are seeded
  verbatim on purpose, so a case can measure the rejection path; what survived
  lands on the result's `repoLayer`. The shipped `repo-config` tier is the worked
  example.
- **Add a tier:** drop a dir with `instances.json` + `tier.json`
  (`{ name, defaultWorkflow, description }`). No code change — `discovery.ts`
  finds it. The workflow must be a built-in durable workflow or one the arm's
  overlay adds (`resolveEvalWorkflow`).
- **Chain a pr-review case over its review rounds (issue #429):** add
  `rounds: [{ head_commit, label? }, …]` — every head the PR was reviewed at,
  oldest first, full SHAs, the LAST equal to `pr.head_commit`. The runner
  (`run-instance.ts`) seeds and pins every round head (`ensurePrCommitsInCache`
  `roundCommits`, pushed to the offline origin as `eval-round-<n>`), then runs
  the REAL workflow once per head IN ORDER: same fake GitHub (round k's review
  and threads — `isOutdated` computed against the round's head — are what round
  k+1 reads; the fake's clock advances an hour per round; `startRound` scopes
  `submittedReviews` and so every grader to the current round), same per-PR
  workspace (`checkoutRound`: tracked files reset, `.lastlight/pr-review/`
  carried; repo context re-injected idempotently), and one in-memory run store
  so post-review's `mergeScratch(reviewLedger, reviewCoverage)` lands
  somewhere. Each round's `GET /pulls/:n/files` is taken from
  `mergeBaseOf(pr.base_commit, round head)` (GitHub's three-dot base — an
  earlier head forked from an older main; equal to `base_commit` for every
  single-round case). Seeded human discussion that happened BETWEEN reviews
  carries `from_round` (reviews, review_comments, issue_comments): the fake
  (`chained: true`) holds it until `startRound(k)` and stamps it with the clock,
  so round 1 never reads the review later rounds are graded on; `planRounds`
  rejects a `from_round` outside `1..rounds.length`. Between rounds, `carryForward` sets `last_bot_review` /
  `bot_review_at_head` / `paths_since_last_bot_review` /
  `pr_diff_unchanged_since_last_review` / `review_ledger` on the next round's
  `pr_state` (the last via core's `deriveReviewLedger(run, priorState)` — no
  copy of the fold), and the context carries `prState` as `dispatchWorkflow`
  does. Everything on the result is the LAST round's; `result.rereview` holds
  every round (`round-<n>/round.json` + artifacts + `full.jsonl` beside the
  trial's logs) and the roll-up — late discoveries (rounds ≥ 2, `anchorDelta`
  against the round's own `prior-review.json`/`units.json`, else the oracle),
  converged / already-raised, coverage, ledger, cumulative gold (each gold once,
  across every round's judged review — one judge grade per earlier round), cost.
  The dashboard shows it in the **Re-review rounds** panel and each row's
  **rounds** button. `--runs N` keeps trial 1's `rereview`. A case with no
  `rounds`, or one, runs exactly as before.
- **Add a PR-scoped case (fix / dependency-merge):** give it a `pr_state` block.
  The harness projects it through **core's own** `renderContext`
  (`src/pr-context.ts`), which is where `{{ciSection}}`, `{{attempt}}`,
  `{{mayMerge}}` and `{{priorNotes}}` come from in production — a case without
  one runs those workflows with every `{{#if}}` guard on the empty branch.
  Grade the verdict with `expect_markers` (`diagnosis_class`,
  `assessment_impact`, …): for those tiers the marker line IS the deliverable,
  and a wrong diagnosis touches no GitHub state, so `expect_github` alone scores
  it green.
- **Give a vendored case a real PR commit:** `repos/<id>/` is the base tree,
  `repos-head/<id>/` is the PR's commit applied on the branch. Without the
  second, base and head are identical and an agent that checks whether `main` is
  broken too correctly answers yes — every red-dependency case then reads as
  `upstream-broken`.
- **Add a model:** add an entry to `models.json` `compare` (`id`, `label`,
  `envKey`); it runs only when its `envKey` is set.
- **Eval an overlay's own prompts/skills, workflows + datasets:**
  `lastlight-evals run --overlay <repo>` (prompts/skills/agent-context shadow
  built-ins; datasets read from `<repo>/evals/datasets/`). Its TypeScript
  workflows (`<repo>/workflows/*.ts`, e.g. from `lastlight fork <workflow>`)
  run too — see "Overlay workflows" below. Overlay workflow YAML does not run
  (the YAML engine is gone).

## Package architecture (the extraction seams)

- **The barrel — the ONLY core coupling.** `run-instance.ts` imports
  `runDurableWorkflow` / `resolveEvalWorkflow` and `ExecutorConfig` from
  `lastlight/evals` (core's `src/evals-api.ts`). Never reach into
  `lastlight/dist/...` deep paths — the barrel is the stable contract. `init.ts`
  also pulls `detectGh` / `bootstrapOverlayRepo` from it, and `src/repo-config.ts`
  pulls `resolveRepoRunConfig` / `invalidateRepoLayer` / `RunRepoConfig` (issue
  #180). `"./dist/*"` is in core's `exports` map and so a deep path *would*
  resolve — don't; add the symbol to `evals-api.ts` instead.
- **The asset-bootstrap footgun (`bootstrap.ts`).** Core's asset loader
  resolves built-in prompts/skills/agent-context from `DEFAULT_ROOT =
  resolve(".")` (the cwd). In-repo that was the core checkout; here the cwd is
  wherever the user ran the CLI. So `run.ts` MUST call `bootstrapAssets()`
  (→ `configureWorkflowAssets({ builtInRoot, overlayRoot })`) **before any
  workflow runs**. `builtInRoot` is the installed `lastlight` package root (or
  `LASTLIGHT_CORE_DIR`). Forget the call and prompts and skills silently fail
  to resolve. It is the first thing `runEval` does.
- **Discovery, not a hardcoded map (`discovery.ts`).** Tiers are directories
  with an `instances.json`, discovered from built-in (`<pkg>/datasets`), user
  (`--datasets`), and overlay (`<overlay>/evals/datasets`) roots —
  overlay-wins-by-name. `defaultWorkflow` comes from a per-tier `tier.json`
  (or the per-instance `workflow`). Adding a tier = dropping a directory; no
  code change.
- **Overlay parity.** `--overlay <dir>` (or `LASTLIGHT_OVERLAY_DIR`) wires BOTH
  the prompt/skill overlay (via `bootstrapAssets`) and the dataset overlay
  (via discovery) from one flag — a bootstrapped `init` repo is exactly such an
  overlay.

## The one invariant

These evals run the **real** production workflows (`issue-triage`, `build`, …)
— their actual durable definitions, prompts, and skills, unmodified. The only deviations from
production are the two we can't do unattended:

1. **GitHub is mocked**, not bypassed — the agent's `github_*` calls hit an
   in-process fake and are recorded.
2. **Approval gates are disabled** so runs never pause.

If a change makes the eval diverge from prod in any *other* way, it's wrong —
the whole point is to test what ships.

## The engine (#435 Phase 3)

Every case runs core's durable workflow through `runDurableWorkflow`
(`apps/server/src/workflows/durable/evals.ts`): the production engine adapter,
runtime and services over a fresh `:memory:` StateDb, driven by `tick()` until
the run finishes. The harness hands it the context it built (as the run's vars),
the executor config, the repo layer, and a config view — the arm's
`models`/`variants` and, for a PR-scoped case, `prPolicy`'s `fix`/`review` —
which the definition's own `configLayer` turns into options, exactly as dispatch
does. The approval map is forced empty. A turn observer gives back per-step rows
(`phase`, `success`, `output`, `error`) plus the `model` each step actually ran
on, and brackets the phase windows; a chained re-review names each round's run
and reads its scratch off the result. A workflow name neither a built-in nor
the arm's overlay defines is a harness error. The YAML engine
(`--engine yaml`) is gone; `--engine durable` / `EVAL_ENGINE=durable` is still
accepted for one release and anything else is refused.
`src/engine-smoke.test.ts` is the $0 guard: one triage case end to end with
agentic-pi's scripted model. The scorecard still stamps `meta.engine`
(`durable`).

### Overlay workflows (#435 Phase 6, slice 5)

An evals workspace is an overlay directory, and the arm's overlay is where its
workflows come from: `Arm.overlayDir` (a `config` arm's own `--overlay`; a
`models` arm carries the primary `--overlay`, or the auto-detected
`./instance`). `run-instance.ts` resolves the case's workflow with core's
`resolveEvalWorkflow(name, arm.overlayDir)` and hands `overlayDir` to
`runDurableWorkflow`, which loads `<overlay>/workflows/*.ts` through the
server's own loader (`src/workflows/overlay/load.ts` + its module hooks, once
per process per overlay): a same-name file replaces the built-in, a new name
adds one, a replacement that keeps the built-in's version is refused. The
overlay `config.yaml`'s `workflows.<name>:` blocks ride on the arm
(`Arm.workflowOptions`, `loadOverlayWorkflowOptions`) into the config view's
`workflows`, where core validates them against that registry (as boot does)
and lays them over the workflow's `configLayer`. **Not applied:** the boot
refusal of an edited file under an unchanged version, which compares against
the hash recorded in the server's database; an eval run has no persistent
store. Instead every result stamps `workflowStamp` (`name`, `version`,
`origin` built-in/overlay, source `hash` — the loader's `overlaySourceHash`
over the file and its relative imports, or over the shipped
`workflow-sources/<name>@<version>.ts` for a built-in — and `forkedFrom`),
set when the workflow resolves so an errored case still has it. The
dashboard's run strip (`MetaStrip`, `lib/workflowStamps.ts`) shows one entry per
distinct stamp and names the arms when they ran different code.
`src/overlay-workflows.test.ts` is the $0 guard (a fork + an added workflow,
scripted model). Under vitest, vite resolves the overlay files' bare imports
from this package (hence the `zod` devDependency); under Node core's hooks
resolve them against core.

## How the mock actually works (don't break these)

- **Auto-merge is GraphQL, not REST.** `github_enable_auto_merge` has no REST
  equivalent — GitHub exposes `enablePullRequestAutoMerge` only through
  GraphQL — so `fake-github.ts` serves `POST /graphql` for that one mutation. A
  REST-only fake 404s the merge workflow's *preferred* path and the agent
  silently falls back to a direct merge, which would make every
  dependency-merge case measure the fallback.
- **The base-URL seam.** The `github_*` tools are agentic-pi's *built-in*
  extension (not a swappable MCP server). agentic-pi ≥ 0.2.11 exposes
  `githubApiBaseUrl`; Last Light threads it `ExecutorConfig.githubApiBaseUrl →
  agenticRun`. `run-instance.ts` sets it to the fake server's URL. This is the
  whole mechanism — our `mechanism.test.ts` guards the consumer side; core has
  its own slim guard (`src/engine/agent-executor.seam.test.ts`) proving it still
  forwards the URL.
- **Static-token mode.** The harness sets `GITHUB_TOKEN` (a dummy) and
  *unsets* `GITHUB_APP_ID`/`GITHUB_APP_INSTALLATION_ID`, so the GitHub
  extension loads but no real installation token is ever minted. The workflow's
  `profile` (issues-write / repo-write, derived from the workflow name) still
  decides which tools exist.
- **Seeding without a clone.** A run only clones from GitHub when
  `ctx.prePopulateBranch` is set. The eval **never sets it**, so no clone
  happens and the agent's cwd is the workspace root `<stateDir>/sandboxes/
  <taskId>` — exactly the dir `seed.ts` pre-populates (fixture @ base_commit +
  a local bare `origin`, so `git push` works offline). If you ever set
  `prePopulateBranch`, the run will try to clone real GitHub.
- **Gates are off.** `runDurableWorkflow` forces the approval map empty and
  has no approvals service, so no step parks; a run that would park fails
  loudly (a harness error) instead of hanging. A chained re-review case
  (`rounds`) names each round's run (`runId`), because the review ledger rides
  in the RUN's scratch (`post-review` → `mergeScratch`) and the next round must
  read it back the way a dispatch does.
- **The per-repo config layer is NOT a REST route (issue #180).** A managed repo's
  committed `.lastlight/` is read by the HARNESS, not by an agent tool, through
  `GitHubClient.fetchRepoConfigTree` — core's own seam for exactly this ("lives on
  the client rather than raw octokit at the call site because the evals harness
  swaps this whole seam for fixtures"). So `fake-github.ts` implements that
  *method*, not the git-tree + blob endpoints underneath it, and a `FakeGitHub` is
  structurally a `GitHubClient` for the one call `fetchRepoLayer` makes. A case
  declares a layer by dropping the tree at `<datasetDir>/lastlight/<instance_id>/`
  (presence IS the declaration — same zero-config spirit as `context/<id>/`); no
  fixture ⇒ `status: "absent"` ⇒ **no layer**, which is the path every pre-#180
  case takes and must stay bit-identical. `run-instance.ts` then hands the
  resolved `RunRepoConfig` to `runDurableWorkflow`'s `repoConfig` exactly as
  `dispatchWorkflow` does in prod. Everything in between — bounds, unpack, merge,
  provenance, warnings, the per-run asset resolver — is core's, unmodified; the
  harness only supplies the two things core normally reads from boot state (the
  base config to merge onto, projected from the ARM, and a per-run cache root).
  See `src/repo-config.ts` and the shipped `repo-config` tier.
- **Repo-context injection (pr-review).** `injectRepoContext` (`seed.ts`) writes a
  synthetic `AGENTS.md`/`CLAUDE.md` into the seeded checkout so the reviewing agent
  reads it (Pi auto-loads the first of `AGENTS.md`>`CLAUDE.md` walking up from the
  agent cwd = the repo dir). `run-instance.ts` resolves two sources — a GENERIC
  block from `<overlay>/repo-context/` (every repo) + a PER-REPO block from
  `<datasetDir>/context/<id>/` — and records `injectedContext` provenance on the
  result. It **appends** to a real `AGENTS.md`/`CLAUDE.md` (never shadows it) and
  git-excludes a freshly-created file. This is a **deliberate, opt-outable**
  (`--no-inject-context` / `EVAL_INJECT_CONTEXT=0`) deviation, faithful to what a
  maintainer could commit — so it doesn't break the "real workflow, unmodified"
  invariant. It's the lever the `lastlight-evals-loop` skill uses to prove
  "add this to your repo → better reviews".

## Metrics gotcha

Token/cost come from the session jsonl the executor's shim writes — and the
*final* result envelope is flushed **fire-and-forget** (`void shim.flush()` in
`agent-executor.ts`). So it can land after the workflow run resolves.
`run-instance.ts` calls `drainSessions()` (wait for the jsonl tree to go quiet)
before `collectMetrics()` and before deleting the temp workspace. Remove the
drain and cost silently reads 0.

## Test vs script (keep the split)

- `src/mechanism.test.ts` — a **real test** in the default `npm test` suite:
  deterministic, AI-free (fake GitHub + the base-URL seam + seed/grade
  red→green). It *should* fail the build if the mock plumbing breaks.
- `src/run.ts` — a **script** (`lastlight-evals run`), a measurement. It exits
  non-zero only on harness error, never because a model scored badly.
- `datasets/**/*.test.ts` are **fixtures** (held-out tests run inside a seeded
  workspace), NOT harness tests — excluded from `vitest.config.ts` (and outside
  `tsconfig`'s `src` rootDir). Keep them excluded or the default suite tries to
  run raw fixture tests.

## Grading = deterministic signals (+ one scoped judge)

- **Execution** (`gradeExecution`): copy the held-out tests in, run them, require
  every `FAIL_TO_PASS` green and every `PASS_TO_PASS` still green — SWE-bench's
  resolved criterion. Held-out tests live in `datasets/<tier>/tests/<id>/`, kept
  out of the seeded repo so the agent can't edit them.
- **Behavioral** (`gradeBehavioral` / `gradeTriage`): assert the recorded
  GitHub mutations (labels, comments, PRs) against the instance's
  `expect_github` / `triage_gold`. Primary signal for triage. Includes a cheap
  `review_submitted` proxy for the pr-review tier.
- **Review** (`gradeReview`, `pr-review` tier only): the posted PR review is
  matched to a human-verified `review_gold` set by an **LLM judge** (`judge.ts`)
  → precision / recall / **F-beta**. The headline is **F1** (β=1, Martian's Code
  Review Bench leaderboard metric); `EVAL_F_BETA` reweights (0.5 → precision 2×),
  mirroring Martian's adjustable F-beta. This is
  the one, deliberately-scoped exception to the deterministic rule — matching a
  free-text review against semantic gold comments can't be done deterministically.
  Triage/code-fix stay judge-free. The judge model is independent of the models
  under test (`EVAL_JUDGE_MODEL`, else a strong default per provider key); a judge
  failure marks the case errored (ungraded), never a silent zero.

### The pr-review approach (Code Review Bench)

The full path, since it's the most involved tier (see README "PR-review tier" for
the user-facing version):

- **Source.** Cases are imported from Martian's **offline** Code Review Bench
  (`scripts/import-martian.ts` → 50 real merged PRs with inlined `golden_comments`,
  base/head SHAs pinned). The tier ships empty by design.
- **Seed.** `seedWorkspacePrReview` clones the real repo into `./.eval-cache/` and
  checks out the PR **head** (see "Seeding without a clone" — the PR head is
  anchored on a branch so the workspace clone carries it; a squash/rebase-merged
  head is off-branch otherwise).
- **Judge (two steps, `gradeReview`).** (1) *extract* the review's distinct
  concrete findings; (2) *match* each to a gold comment. precision = matched ÷
  posted, recall = matched ÷ gold, combined as **F-beta** at `beta` (`--f-beta`
  flag → `opts.judge.beta`, else `defaultBeta()` ← `EVAL_F_BETA`, else 1). The
  dashboard labels the column `F{β}` from `review.beta`.
- **Diff-blind by default (Martian-offline parity).** The judge reads only the
  posted review (body + inline comments from `fake.submittedReviews`), NOT the PR
  diff. `--judge-with-diff` (`opts.judge.withDiff`) makes `run-instance` compute
  `git diff base..head` in the seeded workspace and pass it to `gradeReview`,
  which feeds it to both judge steps (instructed to use it only to interpret
  comments, never to invent findings). Sets `trace.usedDiff` → a `diff-aware`
  badge in the JudgeModal. Off by default because it diverges from the leaderboard.
- **Trace.** `gradeReview` returns a `ReviewTrace` (judge model, the review text
  it read, extracted findings, the gold set, the finding↔gold pairing, raw
  replies). It rides in `InstanceResult.review.trace` → the dashboard's **judge**
  button (`JudgeModal`) renders it, so a score is inspectable, not a black box.
#### Micro-recall + SNR (the recall-first headline)

The per-case F1 mean is the right metric for the Martian leaderboard and the
**wrong** one for steering recall work, so `src/review-metrics.ts` adds a second
set of numbers alongside it (never instead of it). Both ride on `ModelSummary`.

- **Micro-recall** = matched ÷ gold, summed over cases — not the mean of per-case
  recalls. The mean weights a 1-gold case like a 6-gold one, and hands a free
  1.00 to a case with **no gold at all**, which one of the eight `skillspro`
  cases is. `renderTable` names every empty-gold case under the table as a
  precision canary for exactly that reason.
- **SNR** = matched ÷ (posted − matched) — true positives per false positive. It
  replaces precision as the guardrail when the pipeline is deliberately tuned to
  over-produce: it is the number that degrades when a recall intervention goes
  wrong, and that degradation is invisible in F1. **Do not redefine it silently**
  — every rung of the ablation ladder is read against it.
- **The detection floor.** On a 25-finding gold set, one extra hit is McNemar
  p = 0.50 — a coin flip; the floor is ≈ 0.24–0.28 micro-recall, at or above the
  published frontier. `diff-runs.ts` prints the exact paired p beside every Δ so
  nobody reads noise as progress, and `DETECTION_FLOOR_MICRO_RECALL` carries the
  full table. **Gate on mechanism metrics** (obligations, discharge rate, the
  per-family funnel — n in the hundreds), report micro-recall.
- **Three boundaries, not one.** Once an arm emits an evidence packet, recall is
  measured over everything *generated* (internal recall), precision/SNR over
  everything *posted*, and attention cost over what went *inline*. An
  intervention that finds more and shows less then reads as exactly that instead
  of as a regression. All of it degrades to posted-only for an arm that emits no
  packet (the shipped baseline) — `undefined`, never zeros.
- **A missing analyser is not a null result.** A family whose scanner was absent
  is reported `notMeasured`, never "did not convert".

All of it is arithmetic over `posted`/`gold`/`matched`/`trace`, so
`scripts/rescore.ts` back-fills these onto runs measured before they existed —
with no re-run and no spend. It refuses to write if re-scoring changes a
published number, because the comparator for every gate is an old run.

- **Caveat to preserve in docs.** Martian's gold set is **incomplete** (their own
  methodology: it caps at human performance, so a real-but-unlisted finding scores
  as a false positive → understates precision). That's *why* the default is F1,
  not F0.5. Don't re-attribute F0.5 to Martian — their leaderboard headline is F1.

## Models

The model list lives in `models.json` (`default` + a `compare` set); `env.ts`
reads it. Each `compare` entry is key-gated by its `envKey`, so
`npm run eval:compare` only runs models whose provider key is present — adding
an entry with no key is a silent no-op, not an error. `id` must be a spec
pi-ai's registry resolves (`provider/model`); Fireworks ids are the long
`fireworks/accounts/fireworks/models/<x>` form. Provider keys are read from
`process.env` by agentic-pi directly (the harness loads `.env`), so a new
provider just needs its key set + a registry id — no harness change.

## Adding a workflow/tier

When pointing the harness at a new real workflow, check:
- The definition's `policy.gitAccess` (read by `durableGitAccess` in core's
  `src/workflows/durable/git-access.ts`; a step may narrow it with its own
  `access`) maps it to a profile → which `github_*` tools the agent gets. This
  lives in core (`lastlight-core`), not here.
- `fake-github.ts` implements every REST endpoint that profile's tools call.
  Unimplemented routes return 404 on purpose (loud, not silent) — add the route
  rather than masking it.
- A tier is just a directory with `instances.json` + `tier.json` (its
  `defaultWorkflow`). No `TIERS` map to edit — `discovery.ts` finds it. The
  workflow itself must be a built-in durable workflow or one the arm's overlay
  defines (`resolveEvalWorkflow`).

## Parallelism (three axes)

**Across provider families** — `run.ts` runs provider families (OpenAI /
Anthropic / Fireworks — keyed by each model's `envKey`) **concurrently**.

**Within one arm** — `--concurrency N` (default `1`) runs N of that arm's cases
at once, via the shared order-preserving `mapPool` in `src/pool.ts` (also used by
the replay scripts). Serialism within a family was only ever a
rate-limit choice, never a correctness constraint — every case is already
isolated (see the list below). This is what makes an 8-case `pr-review` arm
affordable: serial it is hours, because a pipeline-on case is ~30 minutes.

**Across repeats** — `--repeat-concurrency N` (default `1` = the sequential
repeat loop, untouched) runs up to N of a `--repeats` band's repeats at once,
through the same `mapPool`. Safe for the same reason case concurrency is: every
repeat runs the same arm(s) over ONE overlay, so the asset-root guard window is
taken once for the whole batch (multi-overlay `config` runs and
`--sandbox gondolin` clamp to 1). Sibling runIds are **pre-assigned** before
launch (`assignRunIds` in `src/paths.ts` bumps the second per id, so
simultaneous launches never collide and each `YYYY-MM-DD_HHMMSS` stamp stays
unique — which `backfill-pipeline.ts`'s archive matching keys on);
`meta.repeat.group` stays the first pre-assigned id. The accepted cost is the
**latency instrument**: overlapped repeats contend for CPU/network, so per-phase
`durationMs`/`agentMs` are contaminated — each repeat stamps
`meta.repeat.concurrency` so latency reads can be discounted (verdicts, cost,
recall are unaffected). Composes with `--concurrency`: total in-flight cases =
repeat-concurrency × concurrency, uncapped — size the product against the
provider's rate limit.

Two hard limits, both enforced in code:

- **Arms never overlap.** The workflow asset root is a process global
  (`docs/adr/0001-asset-root-is-process-global.md`), so the concurrent branch
  opens and closes the pool *inside* each arm's `activate()` /
  `releaseOverlayGuard()` window, and asserts every pooled item belongs to that
  arm. Two overlays live at once would either throw or — worse — measure one
  arm's cases against another arm's prompts.
- **`--sandbox gondolin` clamps to 1** (a QEMU micro-VM per case).

`--runs N` trials stay serial within a case. With no `--concurrency` flag the
runner takes the original serial branch unchanged, so the default is a no-op by
construction rather than by argument.

Per-run workspaces were always isolated (a fresh
`mkdtemp` stateDir + a private fake-GitHub port each), so the *only* blocker to
in-process concurrency was shared `process.env`. The fix:

- **Hoist the GitHub env once per batch.** `applyEvalEnv()` installs the
  static-token env (`GITHUB_TOKEN=eval-fake-token`, App vars unset) ONCE around
  the whole run; every `runInstance` is called with `manageEnv: false` so it
  doesn't splice/restore env itself. Every eval run wants the *same* values, so
  a single stable baseline is race-free where per-run splicing would not be.
- **No `process.chdir`.** The `sandbox:"none"` executor threads a per-run `cwd`
  to agentic-pi + child processes; it never changes the process-wide cwd. (If
  that ever changes, in-process concurrency breaks.)
- **`console` is silenced once** for the parallel batch — the per-run `quiet()`
  swap is not concurrency-safe (nested save/restore), so parallel mode drops
  `console.*` for the batch instead. The clack spinner is unaffected (it writes
  via `process.stdout.write`).
- **Live `scorecard.json` writes don't race** despite concurrency:
  `summarize`/`writeScorecard` run synchronously to completion within one
  event-loop turn, so concurrent family loops never interleave a write (and the
  temp-file+rename keeps a polling dashboard from reading a half-written file).

Force serial with `--serial`; a single-family run at the default
`--concurrency 1` keeps the per-run spinner + captured logs.

## Metrics gotcha (per-phase)

**`PhaseMetric.durationMs` / `agentMs` / `costUsd` are the latency instrument.**
Without them a scorecard says a case took 30 minutes and nothing about where they
went, which is why the review pipeline's breakdown had to be read by hand out of
transcripts. Two different quantities, deliberately not merged:

- **`durationMs`** — the measured phase window (`onPhaseEnd` − `onPhaseStart`),
  so it includes workspace provisioning, skill staging and the `until_bash` gate.
  **Absent means the phase never started** (it was skipped), not that it was
  instant.
- **`agentMs`** — summed `duration_ms` over that phase's own `result` envelopes,
  i.e. agent + gate time only. Narrower, but derivable from artifacts a run
  already wrote — which is what lets `scripts/rescore.ts` back-fill a per-phase
  split onto runs measured before any of this existed, with no re-run and no
  spend.

Attribution is one function, `bucketSessionsByPhase` (`src/metrics.ts`) — the
per-phase cost roll-up and the archived `NN-<phase>.jsonl` split read that one
implementation, so they cannot disagree about which phase owned a session. It
applies **two rules, in order**:

1. **The stamp.** The event shim writes a `phase` field onto each session's
   opening and closing envelopes (`apps/server/src/engine/event-shim.ts`), and a
   fan-out branch is stamped with its own branch label (`survey_branch_contract`),
   not its parent's. Present ⇒ that is the answer.
2. **The window**, only when a session carries no stamp: the last phase started
   at/before the file's first line.

**The window rule is a fallback, not a peer.** It is a point lookup, so it cannot
express concurrency *at all* — a `fanout` phase opens six windows within 35 ms and
every one of its sessions resolves to whichever branch opened last. On a measured
run that put $1.23 of a $2.01 case onto one branch, or onto no row at all where
the bucket key was the parent and the `PhaseMetric` rows were the branches.
Widening the slack cannot help: the branches are genuinely simultaneous. It also
mis-files *sequential* phases whose session is written late — `writeCommandSession`
writes a command's session after the command finishes, so `facts`' session landed
at roughly `seed`'s start and billed a model-free bash phase for agent time.

The fallback exists because every run archived before 2026-08-22 lacks the stamp,
and those runs must keep bucketing exactly as they did.

**Summing a fan-out's branch durations does not give wall clock.** Six branches of
16/64/93/101/192/242 s sum to ~708 s across ~242 s of real time. A consumer tells
concurrent siblings from sequential phases by their labels — `PhaseRef` emits
`<parent>_branch_<name>` (`packages/workflow-engine/src/core/phase-ref.ts`), so
rows sharing a `_branch_` parent overlap and want max, not sum.

## Known sharp edges

- The agent can pick the **wrong owner/repo** for GitHub calls on tiny synthetic
  fixtures (it has no real remote to infer from). That's a model/fixture-tuning
  matter, not a harness bug — surfaces as `behavioral✗` (no PR). Stronger models
  fare better; this is the kind of thing the eval is meant to reveal.
