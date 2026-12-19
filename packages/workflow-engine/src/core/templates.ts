/**
 * Minimal template engine for workflow prompt files.
 *
 * Supports:
 *   {{varName}}            — simple variable substitution
 *   {{slugify varName}}    — slugify helper applied to a variable
 *   {{branchUrl file}}     — generate a GitHub branch URL for a file in issueDir
 *   {{#if varName}}...{{/if}} — conditional blocks (no nesting, truthy check)
 *   <!-- … -->              — MAINTAINER NOTE: stripped, never sent to the model
 */

export interface TemplateContext {
  // Core build request
  owner: string;
  repo: string;
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
  issueLabels: string[];
  commentBody: string;
  sender: string;

  // Computed from build request
  branch: string;
  taskId: string;
  issueDir: string;
  bootstrapLabel: string;

  /**
   * True only in server mode (handoff docs externalized to the Last Light
   * store instead of committed into the target repo). Prompts gate their
   * `git add .lastlight/ && commit` behind `{{#if !externalizeArtifacts}}`, so
   * an absent flag defaults to repo behaviour (commit the docs) — fail-safe for
   * any render path that doesn't set it.
   */
  externalizeArtifacts?: boolean;

  /**
   * True when the phase's agent must NOT publish its handoff notes itself:
   * server mode (they are externalized), or a runtime with no GitHub tools.
   * Absent ⇒ the agent publishes, as before — same fail-safe default.
   */
  skipAgentPublish?: boolean;

  /**
   * True when Last Light publishes the phase's handoff notes to the branch
   * after the phase (repo mode, on a runtime with no GitHub tools).
   */
  hostPublishesArtifacts?: boolean;

  /**
   * Dashboard base URL (no trailing slash). Used by the `{{artifactUrl file}}`
   * helper to build a server-mode dashboard link to a handoff doc. Absent when
   * no public URL is configured.
   */
  publicUrl?: string;

  /**
   * Public, unauthenticated, image-only base URL for inline screenshot embeds
   * in the browser-QA comment (`<publicUrl>/admin/api/public/artifacts/<owner>/
   * <repo>/<issueKey>`). The agent appends `/<name>.png` per screenshot. Empty
   * string when no public URL is configured — browser-QA prompts then fall back
   * to filename-only references via `{{#if !artifactBaseUrl}}`.
   */
  artifactBaseUrl?: string;

  /**
   * Id of the approval being created — injected into an approval-gate message's
   * render context by `PhaseExecutor.pauseForApproval` so the `{{approvalUrl}}`
   * helper can deep-link to the focused approval view.
   */
  approvalId?: string;

  // Optional: available during PR phase
  approved?: boolean;
  fixCycles?: number;
  reviewerNote?: string;
  docLinks?: string;

  // Optional: available during fix/re-review phases
  fixCycle?: number;

  // Optional: PR fix request context
  prNumber?: number;
  prTitle?: string;
  prBody?: string;
  failedChecks?: string;
  ciSection?: string;

  // Optional: when set, the harness pre-clones the repo at this branch into
  // the sandbox workspace before the agent starts (see GitSandboxAccess in
  // src/engine/profiles.ts). Used by pr-review / pr-fix so the agent enters
  // a workspace already checked out at the PR's head ref.
  prePopulateBranch?: string;

  // Optional: context snapshot (for architect prompt)
  contextSnapshot?: string;

  // Optional: available during generic loop iterations
  iteration?: number;
  maxIterations?: number;
  previousOutput?: string;

  // Optional: phase outputs from DAG workflow (${phaseName.output} substitution).
  // Values may be strings or structured data (e.g. { approved: true, cycles: 1 })
  // when a phase emits an object via output_var — templates can read
  // {{phaseName.field}} for nested access and ${phaseName.output} for strings.
  phaseOutputs?: Record<string, unknown>;

  /**
   * Mutable phase-to-phase state surfaced from `workflow_runs.scratch`.
   * Used by the socratic explore loop to accumulate Q&A across reply-gate
   * pauses. Templates can read {{scratch.socratic.qa}} etc. via the
   * existing two-level dot notation in renderTemplate.
   */
  scratch?: Record<string, unknown>;

  /**
   * Non-GitHub trigger id (currently only `slack:{teamId}:{channel}:{thread}`).
   * When set, the runner uses this instead of deriving one from
   * owner/repo/issueNumber — that gives Slack-initiated workflows a stable
   * key to pause/resume on.
   */
  triggerIdOverride?: string;

  // Arbitrary extra context
  [key: string]: unknown;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

/**
 * Walk a dotted key like `scratch.socratic.ready` through `ctx`, falling back
 * to `ctx.phaseOutputs` for the first segment. Returns undefined on any
 * missing intermediate.
 *
 * Exported because `{{a.b}}` is no longer the only reader of the context:
 * `resolveTemplatedNumber` (./templated-number.ts) resolves a phase budget's
 * `from:` path, and it must agree with what a prompt would render for the same
 * key — one walk, not two.
 */
export function lookupContextKey(ctx: TemplateContext, key: string): unknown {
  const parts = key.split(".");
  if (parts.length === 1) {
    const val = ctx[key];
    if (val !== undefined && val !== null) return val;
    return ctx.phaseOutputs?.[key];
  }
  let cur: unknown = ctx[parts[0]];
  if (cur === undefined || cur === null) cur = ctx.phaseOutputs?.[parts[0]];
  for (let i = 1; i < parts.length; i++) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  return cur;
}

/**
 * How one `{{key}}` value reaches the rendered text. `text` is the default
 * rendering (a string as is, an object as JSON); the hook returns what is
 * substituted instead. Core's agent-prompt hook wraps every value that is not
 * on its trusted list in untrusted-content markers
 * (`apps/server/src/engine/screen/prompt-vars.ts`). Never called for an absent
 * or empty value.
 */
export type TemplateValueRenderer = (key: string, value: unknown, text: string) => string;

export interface RenderTemplateOptions {
  /** Applied to every `{{key}}` substitution (step 5). Absent: the value as is. */
  value?: TemplateValueRenderer;
}

/**
 * One shell word for `text`: as is when it holds only characters no POSIX
 * shell treats specially, else single-quoted (each `'` as `'\''`). The empty
 * string is `''`.
 */
export function shellQuote(text: string): string {
  if (text === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Render a bash command TEMPLATE (`ctx.bash(name, "<template>")`, an
 * `iterate` loop's string `untilBash`): every `{{key}}` value becomes ONE
 * shell word ({@link shellQuote}), whatever it holds. Run vars carry event
 * text (issue titles, comment bodies, branch names), so an unquoted value
 * would be shell syntax. Write the placeholder bare (`git log {{branch}}`),
 * never inside quotes of your own: `"{{x}}"` keeps the quotes `shellQuote`
 * adds as literal characters. An absent or empty value renders as nothing.
 * `${phase.output}` is not substituted here (a value inserted before the
 * `{{…}}` pass would be scanned again); pass outputs as vars, or better, run a
 * script (`{ script, env }`), where every value is an env var.
 */
export function renderShellCommand(template: string, ctx: TemplateContext): string {
  const { phaseOutputs: _ignored, ...vars } = ctx as TemplateContext & { phaseOutputs?: unknown };
  return renderTemplate(template, vars as TemplateContext, { value: (_key, _value, text) => shellQuote(text) });
}

/**
 * Render a template string with the given context.
 * Processes: {{#if}}, {{slugify}}, {{branchUrl}}, {{varName}}.
 */
export function renderTemplate(template: string, ctx: TemplateContext, opts: RenderTemplateOptions = {}): string {
  let result = template;

  // 0. Maintainer notes: `<!-- … -->` is stripped and never reaches the model.
  //
  //    A prompt rule is only half a rule without the reason it exists — strip
  //    that and the next editor reverts it. But the reason is for the NEXT
  //    EDITOR, not for the model: it is measurement history, and paying context
  //    for it on every phase of every run is a real cost. So the comment is the
  //    seam: it survives in the file and in `git blame`, and costs zero tokens.
  //
  //    Stripped FIRST, so a note may quote `{{placeholders}}` without them
  //    rendering. Safe to apply to every template: no `workflows/prompts/*.md`
  //    has ever contained one. Skill bundles are UNAFFECTED — the agent reads
  //    those from disk with its own tools, never through here — which is what
  //    keeps the security-review `<!-- fp:… -->` markers, a real part of that
  //    skill's output contract, working.
  result = result.replace(/<!--[\s\S]*?-->\n?/g, "");

  // 1. Phase output substitution: ${phaseName.output} → phaseOutputs[phaseName]
  if (ctx.phaseOutputs) {
    const phaseOutputs = ctx.phaseOutputs;
    result = result.replace(/\$\{(\w+)\.output\}/g, (_match, phaseName: string) => {
      const val = phaseOutputs[phaseName];
      if (val === undefined || val === null) return "";
      return typeof val === "string" ? val : String((val as { output?: unknown })?.output ?? JSON.stringify(val));
    });
  }

  const walkKey = (key: string): unknown => lookupContextKey(ctx, key);

  // 2. Conditional blocks: {{#if varName}}...{{/if}} (supports dot notation).
  //    Key segments allow hyphens so phase/model keys like `pr-fix` resolve
  //    (e.g. {{models.pr-fix}}); \w alone would leave them unrendered.
  result = result.replace(
    /\{\{#if\s+(!?)([\w-]+(?:\.[\w-]+)*)\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, negate, varName, body) => {
      const val = walkKey(varName);
      // Truthy: non-empty string, non-zero number, non-empty array, true boolean
      const truthy =
        val !== undefined &&
        val !== null &&
        val !== "" &&
        val !== false &&
        val !== 0 &&
        !(Array.isArray(val) && val.length === 0);
      return (negate ? !truthy : truthy) ? body : "";
    }
  );

  // 3. Slugify helper: {{slugify varName}}
  result = result.replace(/\{\{slugify\s+(\w+)\}\}/g, (_match, varName) => {
    const val = ctx[varName];
    if (val === undefined || val === null) return "";
    return slugify(String(val));
  });

  // 4. Branch URL helper: {{branchUrl filename}}
  // Generates: https://github.com/{owner}/{repo}/blob/{branch}/.lastlight/issue-{N}/{file}
  result = result.replace(/\{\{branchUrl\s+(\S+)\}\}/g, (_match, file) => {
    const encoded = encodeURIComponent(ctx.branch);
    return `https://github.com/${ctx.owner}/${ctx.repo}/blob/${encoded}/${ctx.issueDir}/${file}`;
  });

  // 3b. Artifact URL helper: {{artifactUrl filename}} — mode-aware link to a
  // handoff doc. In repo mode it's identical to {{branchUrl}} (the doc is
  // committed on the branch). In server mode the doc lives on the Last Light
  // host, so the link points at the admin dashboard's Repos view (the Assets
  // sub-tab, which now hosts the artifact viewer). Falls back to the branch URL
  // when no publicUrl is configured so a server-mode deploy without PUBLIC_URL
  // still produces a usable (if GitHub-less) link.
  result = result.replace(/\{\{artifactUrl\s+(\S+)\}\}/g, (_match, file) => {
    const branchHref = `https://github.com/${ctx.owner}/${ctx.repo}/blob/${encodeURIComponent(ctx.branch)}/${ctx.issueDir}/${file}`;
    if (!ctx.externalizeArtifacts) return branchHref;
    if (!ctx.publicUrl) return branchHref;
    // Whole-workspace backends relocate the docs to ../.lastlight/<key> (so
    // `git add -A` skips them); the store key is the bare <key> either way,
    // matching `buildAssetIssueKey` (core's `state/build-assets.ts`).
    const issueKey = ctx.issueDir.replace(/^(?:\.\.\/)?\.lastlight\//, "");
    const base = String(ctx.publicUrl).replace(/\/+$/, "");
    const q =
      `repo=${encodeURIComponent(`${ctx.owner}/${ctx.repo}`)}` +
      `&key=${encodeURIComponent(issueKey)}` +
      `&doc=${encodeURIComponent(file)}`;
    return `${base}/admin/?tab=repos&rtab=assets&${q}`;
  });

  // 3c. Approval URL helper: {{approvalUrl}} — deep link to the focused
  // approval view for the gate currently being rendered. `approvalId` is
  // injected into the message context by PhaseExecutor.pauseForApproval, and
  // `publicUrl` is the dashboard base. Renders empty when either is absent
  // (e.g. no PUBLIC_URL configured) so the rest of the gate message still
  // posts cleanly.
  result = result.replace(/\{\{approvalUrl\}\}/g, () => {
    if (!ctx.publicUrl || !ctx.approvalId) return "";
    const base = String(ctx.publicUrl).replace(/\/+$/, "");
    return `${base}/admin/?approval=${encodeURIComponent(String(ctx.approvalId))}`;
  });

  // 5. Simple variable substitution: {{varName}} and {{a.b.c...}}.
  //    Dotted access first checks top-level ctx, then falls back to
  //    ctx.phaseOutputs[parent] for the first segment so YAML phases can
  //    emit structured output via `output_var` and downstream prompts can
  //    read it directly — and the socratic explore loop can read
  //    {{scratch.socratic.qa}}.
  //    Key segments allow hyphens (e.g. {{models.pr-fix}}) — see #1.
  result = result.replace(/\{\{([\w-]+(?:\.[\w-]+)*)\}\}/g, (_match, key: string) => {
    const val = walkKey(key);
    if (val === undefined || val === null) return "";
    const text = typeof val === "object" ? JSON.stringify(val) : String(val);
    return opts.value && text !== "" ? opts.value(key, val, text) : text;
  });

  return result;
}
