/**
 * The prompt templates and skills each built-in workflow uses — what
 * `lastlight fork <workflow>` and `lastlight repo fork <workflow>` copy.
 *
 * The workflows are durable TypeScript in `lastlight-core`
 * (`apps/server/src/workflows/durable/workflows/`), which the CLI may never
 * import, so the facts it needs live here as data. Core's
 * `tests/workflows/workflow-assets-manifest.test.ts` pins this table against
 * the registered definitions: the names must match, and each entry must list
 * exactly the `prompts/*.md` paths and skill names its port's source uses.
 * Change a port's prompts or skills and that test names the entry to update.
 */

export interface WorkflowAssetRefs {
  /** Prompt templates, relative to `workflows/` (e.g. `prompts/review.md`). */
  readonly prompts: readonly string[];
  /** Skill names (`skills/<name>/SKILL.md`). */
  readonly skills: readonly string[];
}

export const BUILT_IN_WORKFLOW_ASSETS: Readonly<Record<string, WorkflowAssetRefs>> = {
  answer: { prompts: ["prompts/answer.md"], skills: ["issue-answer"] },
  build: {
    prompts: [
      "prompts/architect.md",
      "prompts/executor.md",
      "prompts/fix.md",
      "prompts/guardrails.md",
      "prompts/pr.md",
      "prompts/re-reviewer.md",
      "prompts/reviewer.md",
    ],
    skills: ["building", "code-review"],
  },
  demo: { prompts: ["prompts/demo.md"], skills: ["browser-qa", "building", "demo"] },
  "dependabot-ci-fix": {
    prompts: ["prompts/dependabot-ci-fix.md", "prompts/diagnose-ci.md"],
    skills: ["building", "fixing"],
  },
  "dependabot-pr-merge": { prompts: ["prompts/dependabot-pr-merge.md"], skills: ["code-review", "dependency-impact"] },
  explore: {
    prompts: ["prompts/explore-ask.md", "prompts/explore-publish.md", "prompts/explore-read.md", "prompts/explore-synthesize.md"],
    skills: [],
  },
  "issue-comment": { prompts: [], skills: ["issue-comment"] },
  "issue-triage": { prompts: [], skills: ["issue-triage"] },
  "pr-comment": { prompts: [], skills: ["pr-comment"] },
  "pr-fix": { prompts: ["prompts/diagnose-ci.md", "prompts/pr-fix.md"], skills: ["building", "fixing"] },
  "pr-review": {
    prompts: [
      "prompts/review-select.md",
      "prompts/review-site.md",
      "prompts/review-triage.md",
      "prompts/review.md",
      "prompts/survey-unit.md",
    ],
    skills: ["code-review", "pr-review"],
  },
  "qa-test": { prompts: ["prompts/qa-browser.md", "prompts/qa-synth.md", "prompts/qa-test.md"], skills: ["browser-qa", "building", "qa-test"] },
  "repo-health": { prompts: [], skills: ["repo-health"] },
  "security-feedback": { prompts: [], skills: ["security-feedback"] },
  "security-review": { prompts: [], skills: ["security-review"] },
  "ticket-comment": { prompts: [], skills: ["issue-comment"] },
  verify: {
    prompts: ["prompts/verify-browser.md", "prompts/verify-synth.md", "prompts/verify.md"],
    skills: ["browser-qa", "building", "verify"],
  },
};

/** Every built-in workflow name, sorted. */
export function builtInWorkflowNames(): string[] {
  return Object.keys(BUILT_IN_WORKFLOW_ASSETS).sort();
}

/** The prompts and skills a built-in workflow uses; throws for an unknown name. */
export function builtInWorkflowAssets(name: string): WorkflowAssetRefs {
  const refs = Object.hasOwn(BUILT_IN_WORKFLOW_ASSETS, name) ? BUILT_IN_WORKFLOW_ASSETS[name] : undefined;
  if (!refs) throw new Error(`Unknown workflow: "${name}" (built-ins: ${builtInWorkflowNames().join(", ")})`);
  return refs;
}
