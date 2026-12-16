# Writing a workflow: fork or add, end to end

An overlay changes what Last Light *does* with TypeScript files in
`instance/workflows/`. A file named after a built-in **replaces** it (a fork);
any other name **adds** a workflow. Both join the catalog like a built-in:
they route through their `on:`, get their declared git access, take their own
config block, and show in the dashboard. The public guide is
<https://lastlight.dev/docs/workflows/authoring>.

## Rules the loader enforces

- Each `.ts` file at the top of `workflows/` is one workflow, named after its
  file, exporting `definition` (from `defineWorkflow`) and optionally
  `configLayer(cfg)`.
- Helpers live in a subdirectory (`workflows/lib/x.ts`), imported relatively
  as `./lib/x.js`. A helper at the top level would be read as a workflow.
- Bare imports resolve against Last Light's own installed packages. There is no
  `package.json` and no install in the overlay. Use
  `lastlight-workflow-engine/durable` (`defineWorkflow`, `ctx` types,
  `iterate`, `reviewLoop`), `lastlight-core/workflows` (the helper API: guards,
  `defineGuard`, `modelFor` / `variantFor`, phase notes, the fix loop,
  pr-review's helpers), `zod` and `node:*`. Anything else installed may change
  between releases; the check catches it.
- **Bump `version` on every edit.** Boot records each overlay workflow's source
  hash (the file plus its relative imports) with its version and refuses to
  boot when the source changed under the same version, naming the file. A fork
  may never reuse the built-in's version (`lastlight fork` writes
  `<v>-fork.1`).
- Every prompt and skill an agent step uses is listed in
  `assets: { prompts, skills }`. Boot fails if one does not resolve; a step
  naming an undeclared one fails the run.
- Only the operator overlay supplies workflow code. A repo's `.lastlight/`
  never does.

## Fork a built-in

```bash
cd instance
lastlight fork pr-review                 # workflows/pr-review.ts, version "1-fork.1"
lastlight fork pr-review --with-assets   # … and its prompts + skills
```

Edit the copy. Common edits:

- **Add a step**: wrap `run`, e.g.
  ```ts
  run: async (ctx) => {
    const rules = await ctx.bash("house-rules", "echo house rules checked");
    if (!rules.success) return { success: false, summary: "house-rules failed" };
    return run(ctx);
  },
  ```
- **Change its triggers**: edit `on:`. A fork of issue-triage that ignores new
  issues and runs only on a label:
  ```ts
  on: [{ event: "issue.labeled", label: "triage-me" }],
  ```
- **Change its policy** (`gitAccess`, `workspace`, `prScoped`) or options.

Then bump the version if you edit it again (`1-fork.2`). Later,
`lastlight fork <wf> --upstream-diff` shows what changed in the built-in since
the fork (see `forking.md`).

## Add a workflow

```ts
// instance/workflows/license-audit.ts
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
import { auditManifest } from "./lib/licenses.js";

export const definition = defineWorkflow({
  name: "license-audit",
  version: "1",
  description: "Check that a pull request's package.json declares an allowed license.",
  options: z.object({ allowed: z.array(z.string()).default(["MIT"]) }),
  policy: { gitAccess: "read", workspace: "per-run", prScoped: true, prepopulatePrHeadRef: true },
  classification: {
    intent: "license-audit",
    description: "LICENSE-AUDIT: the user asks whether this pull request's license is allowed.",
    examples: ['"is this license ok?" on a PR → INTENT: LICENSE-AUDIT, REPO: NONE, ISSUE: NONE, REASON: NONE'],
  },
  on: [{ event: "pr.opened" }, { intent: "license-audit", in: ["pr"] }],
  async run(ctx) {
    const manifest = await ctx.bash("read-manifest", "cat package.json", { access: "read" });
    if (!manifest.success) return { success: false, summary: "could not read package.json" };
    const verdict = await ctx.step("audit", () => auditManifest(manifest.output, ctx.options.allowed));
    await ctx.notify("verdict", "{{message}}", { message: verdict.message });
    return { success: true, summary: verdict.message };
  },
});
```

Its options come from `config.yaml`:

```yaml
workflows:
  license-audit:
    allowed: [MIT, Apache-2.0]
```

Boot checks the block against the `options` schema: an unknown workflow, an
undeclared key or a bad value stops the boot naming the key. The block works for
built-ins and forks too; a repo's `.lastlight/` cannot set it.

## `on:` matchers and guards

- `{ event: "pr.opened" }` (or a list). Events: `issue.opened`,
  `issue.reopened`, `issue.labeled`, `pr.opened`, `pr.synchronize`,
  `pr.reopened`, `pr.labeled`, `pr.review_requested`, `pr.checks_failed`,
  `pr.checks_passed`, `pr.checks_settled`, `comment.created`, `ticket.labeled`.
  `label: "x"` only on a `*.labeled` event.
- `{ command: "verb", in: ["issue", "pr"] }`: a typed `@bot verb`, never
  classified. Lower-case kebab-case; `approve` / `reject` are reserved.
- `{ intent: "name" | [...] | "*", in: [...], tier? }`: a classified request
  on `issue` / `pr` / `slack` (default) or `jira`. `tier: "claim"` takes the
  request from other intent matchers; `"fallback"` runs only if nothing else
  did. `classification` teaches the classifier the word; the matcher routes it.
- **Every matching workflow runs.** No `on:` means dispatch-only (crons,
  `lastlight run`, the dashboard).
- `guard:` narrows a matcher. Built-ins from `lastlight-core/workflows`:
  `issueIsQuestion`, `issueIsWork`, `autonomyStage`, `reviewRequestLabel`,
  `requestedFromBot`, `dependencyPr`, `notDependencyPr`, `retryDependency`,
  `retryNonDependency`, `reporterRetriage`, `securityScanSummary`,
  `slackRepoTarget({ missing })`, `slackRepoOptional`. Your own:
  `defineGuard("lowerCamelName", (input) => ({ run: true }) | { run: false, reason } | { reply })`.
- `routes:` in `config.yaml` is retired (boot error). To redirect an event,
  fork the workflow and edit its `on:`.

## Check, deploy, watch

1. **Check locally** (in the overlay):
   `docker run --rm --entrypoint lastlight-workflows -v "$PWD:/overlay:ro" ghcr.io/nearform/lastlight-agent:<deploy.version> check /overlay`.
   It typechecks against the release, runs the loader's checks and every
   config/catalog check boot runs, printing `file:line:col`. Add
   `--no-secrets` when the overlay has no `secrets/` (a config-required secret
   such as `JIRA_*` is then not demanded).
2. **Commit and open a PR** on the overlay repo. Its
   `.github/workflows/validate.yml` runs the same check with `--no-secrets`. (An overlay
   scaffolded before overlay workflows existed needs that file added by hand;
   `lastlight server setup` writes it for a new one.)
3. **Deploy** with `lastlight server update` (or the overlay's auto-deploy
   Action). It runs the check in the new image before restarting; a failure
   stops the deploy and the old version keeps running. It then writes graphs
   into `instance/workflow-graphs/` (gitignored) for the dashboard.
4. **In-flight runs**: a run started on a version that is no longer registered
   (the built-in a fork replaced, or an older fork version) fails at boot and
   its issue/PR/thread gets a re-run link. Deploy when nothing long is parked.
5. **Several workflows on one PR**: `prScoped` workflows run one at a time per
   PR. A second, different workflow waits until the first finishes (even while
   the first is parked at an approval gate); a duplicate of the running work
   is dropped.
6. **Debug** a run with the `lastlight-debug` skill
   (`lastlight workflow list --workflow <name>`, `lastlight workflow log <id>`).

## Measure it with evals

An evals workspace's overlay (`./instance`, or `--overlay`) loads
`workflows/*.ts` through the server's loader: a fork runs instead of the
built-in, and an added workflow runs by name. Results are stamped with
`name@version #hash`. Bump the fork's version per candidate. See the
`lastlight-evals-loop` skill, lever (w).

## Done when

The workflow file (and any `lib/` helpers) is in `instance/workflows/`, the
check passes against the pinned release, any `workflows.<name>:` block is in
`config.yaml`, and the deploy ran. Report the file, its version, its `on:`, and
how to see its runs.
