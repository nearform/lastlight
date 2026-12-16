# The levers — what to edit, and the escalation ladder

Every lever changes eval outcomes **without touching core** — core's code is
never edited. You only edit the deployment overlay (`instance/`) and, with
sign-off, the dataset. Prefer the lowest lever that can move the whole failure
cluster; escalate only with a written reason. The ladder is (a) → (w) → (b) →
(c): (w), forking the workflow, is generic like (a) but heavier, and (b)/(c) are
the game-able, signed-off ones.

## Pattern → lever map

| Diagnosed pattern (from TRAIN traces) | Most likely lever |
|---|---|
| Posts noise / nits the rubric says to suppress (precision loss) | (a) tighten the severity/precision bar in `code-review` skill |
| Misses a whole class of real issues, e.g. security, concurrency (recall loss) | (a) add that class to the reviewer's what-to-check rubric/prompt |
| Reviews against the wrong conventions for a repo | (a) generic repo-context, or (b) per-repo context |
| The failure is in the phase wiring no prompt can reach: a step that never runs, runs in the wrong order, on the wrong model/option, or a missing step (e.g. a verification pass before posting) | (w) fork the workflow |
| Wrong-fit findings because it lacks a repo's build/test/domain norms | (b) per-repo `AGENTS.md` (a portable recommendation) |
| A gold comment is a non-actionable nit, or a clear real finding scores as a false positive because gold omits it | (c) fix the gold — rare, evidence required |

## (a) Prompts / skills / persona + generic repo-context — *generic, auto*

The preferred lever. A change here must generalize to every repo. Edit copies in
the overlay (fork with `lastlight fork <workflow>` / `lastlight fork agent-context`,
or create the shadowing file at the same logical path — see the **lastlight-overlay**
skill). Common targets:

- `instance/skills/code-review/SKILL.md` — the severity rubric + precision bar
  (what findings survive). The highest-leverage file for precision problems.
- `instance/skills/pr-review/SKILL.md` — the review procedure (confidence gate,
  findings-file contract).
- `instance/workflows/prompts/reviewer.md` — the reviewer prompt text.
- `instance/agent-context/rules.md` / `soul.md` — global persona/rules the agent
  reads via the workspace `AGENTS.md`.
- `instance/repo-context/AGENTS.md` — **generic** synthetic repo context the
  harness injects into *every* seeded pr-review repo. Use for guidance that would
  help a reviewer on any codebase (e.g. "prefer concrete, line-anchored findings;
  suppress pure style nits"). Held-out gates a keep, so it must genuinely
  generalize.

## (w) Fork the workflow — *generic, measured like (a), kept with sign-off*

When the diagnosed pattern lives in the workflow's wiring rather than its text,
fork the workflow's TypeScript into the overlay and edit that. The harness loads
`instance/workflows/<name>.ts` through the server's own loader, so the fork
**replaces the built-in** in every eval run exactly as it would on a server
booted with that overlay.

```bash
lastlight fork pr-review   # run from the evals workspace or inside instance/ (no checkout needed;
                           # keep the lastlight CLI at the same version as lastlight-evals)
# → instance/workflows/pr-review.ts, version "1-fork.1", forkedFrom { pr-review, 1 }
```

- **Minimal edit, then bump `version` on every candidate** (`1-fork.1` →
  `1-fork.2`, …). Boot refuses an edited fork whose version did not change, and
  the bump keeps the journal's candidates distinct by name too.
- **Same discipline as (a).** It must generalize to every repo (no
  `instance_id`, repo or path special-cases in the code), passes the auditor, is
  ranked on TRAIN (§7a) and confirmed on HELD-OUT once (§7b).
- **Check the stamp.** Every result carries `workflowStamp` (`name`, `version`,
  `origin: "overlay"`, source `hash`; the dashboard's run strip shows it as
  `pr-review@1-fork.2 #<hash8>` with an `overlay` badge). Before reading a diff,
  confirm the baseline ran the code you think it did and each candidate ran its
  own edit: two arms with one hash measured the same code.
- **Keeping a fork is a maintenance commitment**, so a KEEP stops for human
  sign-off with the Δ and the diff against the built-in: from then on core's
  fixes to that workflow do not reach the deployment (`lastlight fork pr-review
  --upstream-diff` shows what it is missing). Prefer an (a) edit that moves the
  same cluster.
- Never a lever: workflow YAML (the YAML engine is gone; `instance/workflows/*.yaml`
  refuses the server's boot), and core's own workflow source.

## (b) Per-repo injected context — *portable finding, signed-off*

A dataset sidecar the harness injects **only for that case's repo**:

```
datasets/pr-review/context/<instance_id>/AGENTS.md      (or CLAUDE.md)
```

This is the *"add this to your repo and your reviews improve by X"* recommendation
— honest because it's exactly what a maintainer could commit. It is **case-scoped**,
so the held-out generalization gate doesn't apply; instead it needs human sign-off
and must pass the no-gold-leak auditor (it must NOT describe this PR's specific
findings — only standing repo conventions, architecture, and review priorities).

How injection works (so you can trust it lands): the harness writes the block into
the file the agent's runtime actually reads — it appends to an existing
`AGENTS.md`, else an existing `CLAUDE.md` (never creating an `AGENTS.md` that would
shadow it), else creates a fresh `AGENTS.md`. Pi auto-loads that file walking up
from the agent's cwd, so it reaches the model every phase with no prompt change.
Toggle off for a clean control run with `--no-inject-context` (or
`EVAL_INJECT_CONTEXT=0`). Provenance is recorded on each result
(`injectedContext`).

## (c) The eval itself — *rare, signed-off*

Edit the case in `datasets/pr-review/instances.json`:

- `review_gold[]` (`{ file?, line?, severity, description }`) — the correct answer.
- `pr.body` / `problem_statement` — what the agent is told about the PR.

Only when the gold is **demonstrably wrong or incomplete** — never to force a
failing case to pass. The justification must name the evidence (e.g. "the human
PR review made this exact point; gold omitted it, so a correct finding scored as a
false positive"). Martian's gold set is known-incomplete by design, so a
real-but-unlisted finding scoring as a false positive is expected — that is *not*
on its own grounds to edit gold; it's why the headline metric is F1, not F0.5.

## Escalation ladder

Try (a) first. Escalate to (w) only when the pattern is in the workflow's wiring
and no prompt/skill edit can move it. Escalate to (b) only when the pattern is
genuinely repo-specific (a convention that doesn't generalize). Escalate to (c)
only when the eval is wrong. Record the reason for every escalation in the
journal.
