# Parity ledger

Once a workflow's port has merged, any PR that changes that workflow's YAML behaviour must update the port in the same PR or add a line here. That covers the YAML file, the prompts it consumes, its handlers, and the runner, admission or resume behaviour it relies on. The cut-over PR does not merge while any line is open.

| Date | PR | Workflow | YAML-side change | Port change needed | Status |
|---|---|---|---|---|---|
| 2026-12-14 | #556 | `ticket-comment` (new), `answer` on a Jira ticket | #556 adds the `ticket-comment` YAML workflow (a Jira mention that asks or discusses: the `issue-comment` skill with the ticket as subject, its reply posted on the ticket) and runs `answer` from the Jira trigger label. The durable branch already carries the Jira subject (the row's `jira` handle, `durableRunSubject`), so a port's messages reach the ticket. | Port `ticket-comment` (a single-agent port like `issue-comment`), and a FakeJira e2e twin for it and for `answer` on a ticket. | Done (this PR): `durable/workflows/ticket-comment.ts`, and `tests/e2e/jira.e2e.test.ts` runs both scenarios as twins (`histories/jira-{ticket-comment,answer}[-durable].json`, the ticket's comments and threads recorded). The twin also found durable rows recorded no `triggeredBy`/`triggerActorType`; dispatch now writes both, as the YAML row does. |
