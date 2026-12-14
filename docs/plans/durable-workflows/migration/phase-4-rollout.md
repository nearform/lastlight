# Phase 4: rehearse and roll out

**Goal:** the cut-over reaches both production hosts with nothing run twice and nothing lost.

**Entry gate:** the cut-over PR approved, with its build available. **Exit gate:** the canary host healthy through the soak, then the other hosts deployed and healthy.

## 1. Rehearse on a copy of the canary host's database

Take the copy with the documented snapshot method. Never `cp` a live WAL database.

1. Start the current release on the copy and create scripted runs parked at gates (build at `post_architect`, a reply gate).
2. Cut over to the PR build. YAML runs in flight fail with the re-run link, and new durable runs start.
3. Park durable runs at gates, then **roll back** to the previous release. It must ignore durable rows (rollback guard) and boot cleanly on the additive schema.
4. **Roll forward** again. Parked durable runs resume on approval. Nothing runs twice, and nothing fails silently.
5. Record the results in the cut-over PR.

## 2. Pre-deploy checks (each host)

- Count parked YAML approvals and in-flight YAML runs. Tell the affected repos, or wait for them to drain.
- Confirm the previous release has been stable on that host.
- Confirm a database snapshot from that day exists.

## 3. Release

A minor version bump, with a breaking-change note: overlay workflow YAML now fails at boot. Publish through the normal GitHub Release flow.

## 4. The canary host first

Bump `deploy.version` in the canary host's overlay (auto-deploy). Watch:

- runs start and finish; admission and the cap hold;
- approvals from GitHub, Slack and the admin API resume runs;
- pr-review with `review.analysis` on posts and resolves threads;
- `ow_*` lease and heartbeat logs show no lapses;
- no `MISSING_DEFINITION` churn;
- the executions view, cost and the evals contract are intact;
- BlobStore growth and the retention sweep;
- on a host with `sandboxGateway` providers, agent turns still authenticate through the model gateway, and a search of the BlobStore, `ow_*` rows and logs for each configured key's value finds nothing.

Soak for the agreed period, at least several days of normal traffic, including at least one approval that waits overnight.

## 5. The other hosts

Only once the canary host is healthy. Same checks, on each host's own model providers.

## 6. Evals

After the cut-over, under the eval spend gate: free audits and replays first, and no paid arms without the user's go-ahead.

## Rollback

Roll back by redeploying the previous release. The rollback guard makes it ignore durable rows. Durable runs parked at the time stay parked until roll-forward, or are cancelled by hand.
