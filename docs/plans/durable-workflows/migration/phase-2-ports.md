# Phase 2: dormant ports

**Goal:** all 15 agent workflows exist as `defineWorkflow` modules on main, tested on the durable engine, and unreachable from dispatch.

**Changes prod behaviour?** No.

**Entry gate:** Phase 1 exit. #497 merged or explicitly parked (#451 merged as #539) ([in-flight PRs](README.md#in-flight-prs-snapshot-2026-12-12)).

**Exit gate:**
- all 15 ports merged;
- graph gate green, with zero opaque nodes and names;
- the decision 8 must-pass e2e scenarios green on the durable engine;
- recorded histories captured for every port;
- the parity ledger empty.

## Every port

- Lives at `apps/server/src/workflows/durable/workflows/<name>.ts`, with the step-composing helpers in `workflows/durable/lib/`.
- Declares its `options` schema, covering every setting the YAML version reads from config today. There are no live config reads.
- Parses agent output into typed values with `ctx.agent(name, { parse })`. `scratch.*` harvests become explicit parse steps.
- Follows design rules 1–7 (`10-prerequisites.md`) and decisions 16–24.
- Has unit tests on the in-memory engine covering its branches: BLOCKED, caps, skipped phases and parse failures. The edge-coverage report is reviewed in the PR.
- Has an e2e scenario run on the durable engine. The harness gains an `engine: "durable"` option that drives `DurableRuntime` directly, because dispatch is still YAML.
- Commits its graph file and records its e2e history.
- From its merge on, it's covered by the parity ledger: any later YAML change to the workflow must change the port too.
- Exports its `definition` and a composable `run(ctx, options)` from its module, so the `lastlight-core/workflows` barrel can re-export it and an overlay can shadow it by composing ([Phase 6](phase-6-overlay-workflows.md)).

The YAML→TS converter on the spike branch is a **reference only**. It shows what each workflow does today, including the hidden `scratch.*` writers. Ports are written by hand, in their final shape.

## Order

1. **The clean eight:** answer, dependabot-pr-merge, issue-comment, issue-triage, pr-comment, repo-health, security-feedback, security-review. Start with issue-triage, the first must-pass scenario.
2. **build, explore, verify, qa-test, demo.**
   - The checklist reporter moves onto `ctx.notify` plus hooks.
   - `requires_sandbox` and `final_message` become options and steps.
   - Must-pass for `build`: the BLOCKED stop; and park → restart → approve via the admin API → reviewer fix cycle → PR.
   - Carry #539's stage approval gates (`_autonomyGates`, add-only) as frozen options, with a test that they hold across resume. Carry #512's autonomy setting.
3. **pr-fix and dependabot-ci-fix.** Fix markers become explicit parse steps. Add the bot-branch routing case (#442).
4. **pr-review last**, in the [port shape from `10-prerequisites.md`](../10-prerequisites.md#pr-review-port-shape):
   - survey wrapped in one step, using the cache in `cache/unit-survey/`;
   - the site fan-out in one `sandboxSession`;
   - post-review split into plan, publish (idempotent) and ledger steps;
   - the classification block from `7db4fdb1`;
   - the dispatch half of #455 (`headFetchRef`, `prePopulateBranch`), plus reading `policy.prepopulatePrHeadRef`;
   - the dispatch-time `prState` in the run input for `resolveReviewPost`;
   - `ctx.agent` keeps the same executor, so #496 still holds, and so does #497's Claude Code runtime if it landed. So do #540's per-turn credentials and #541's model gateway: the site fan-out's lanes each resolve their own turn's credential, and the credential canary from Phase 1 runs on the port.

   Must-pass: inline comments posted, and a re-review on push that resolves threads, with `review.analysis` on.

## Checkpoint before Phase 3

Re-check the [in-flight PR table](README.md#in-flight-prs-snapshot-2026-12-12) and the [cut-over criteria](README.md#when-to-cut-over-all-must-hold). Pick the cut-over window with the user.
