Create a pull request for the work on branch {{branch}}.

Use the MCP tool github_create_pull_request with the following:
- owner: {{owner}}
- repo: {{repo}}
- head: {{branch}}
- base: {{baseBranch}}
- title: A concise title describing the change{{#if subjectRef}} (reference {{subjectRef}}){{/if}}
- body: A markdown body that includes EXACTLY these sections in order:
{{#if subjectLink}}
  {{subjectLink}}
{{/if}}
  ## Summary
  (3-6 bullet points describing what changed)

  ## Planning and execution docs
  - [Guardrails report]({{artifactUrl guardrails-report.md}})
  - [Architect plan]({{artifactUrl architect-plan.md}})
  - [Executor summary]({{artifactUrl executor-summary.md}})
  - [Reviewer verdict]({{artifactUrl reviewer-verdict.md}})
  - [Status]({{artifactUrl status.md}})

  Before adding each link above, run `ls -1 {{issueDir}}/`
  and OMIT any line whose file doesn't exist on disk. Use the
  exact full https URLs above as written — do NOT shorten to relative paths,
  they will not render in the PR description.

  ## Test results
  (paste the actual test/lint/typecheck output from executor-summary.md){{#if !review.approved}}

Note: There are unresolved reviewer issues after {{review.cycles}} fix cycles. See reviewer-verdict.md on the branch.{{/if}}

{{#if autonomyMerge.auto}}AUTO-MERGE: this build ran as an autonomous pipeline stage
configured with `on_merge: auto`, so after the PR exists call
`github_enable_auto_merge` for it (owner `{{owner}}`, repo `{{repo}}`, the PR you
just created).

Enabling auto-merge is NOT merging. It hands the decision to GitHub, which lands
the PR only once CI and branch protection are satisfied — so the repo's own
rules still gate it, and a red build simply never merges. Do NOT call
`github_merge_pull_request` under this policy, and do NOT merge by any other
means: merging directly is the one action this policy does not authorise,
because it bypasses the checks that make the automatic landing safe.

If auto-merge cannot be enabled — the repository has the feature disabled, or
branch protection refuses it — then STOP. Say so plainly in the PR body (one
line, naming the error GitHub returned) and leave the PR open for a human to
land. Do not retry it as a direct merge.

{{/if}}Do NOT post a comment with the PR link — the harness adds it to the status
checklist on the issue automatically. Just create the PR.

Update status.md: current_phase = complete, add pr_number.
{{#if !externalizeArtifacts}}Then `github_publish` with `{ owner: "{{owner}}", repo: "{{repo}}", message: "status: PR created{{forSubject}}", include: [".lastlight"] }` — one signed commit of `.lastlight/` only, so nothing else in the checkout rides along.{{/if}}{{#if externalizeArtifacts}}Do NOT git add or commit {{issueDir}}/ — the harness persists it to the Last Light server automatically.{{/if}}

OUTPUT: The PR number and URL (so the harness can link the PR from the checklist).
