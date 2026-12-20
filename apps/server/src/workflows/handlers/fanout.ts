/**
 * The pieces of the retired YAML `type: fanout` handler that the durable
 * `pr-review` port's `site-review` fan-out still uses: the backend concurrency
 * ceiling, the provider-error retry test, a branch's attached context file, and
 * the gate re-run section.
 */
import { isSafeRelPath, readAgentText } from "../../sandbox/agent-fs.js";
import { isTerminated } from "lastlight-workflow-engine";
import type { SandboxBackend } from "../../config/config.js";
import { logger } from "../../logging/logger.js";

const log = logger("fanout");

/**
 * How many agent sessions a backend may have in flight against ONE provisioned
 * workspace.
 *
 * This is the safety valve, and the asymmetry in it is the whole point.
 *
 *  - **`none`** runs agentic-pi in the harness process. `InProcessSandbox.runAgent`
 *    holds no per-call mutable state — every per-run value (`githubAuthEnv`,
 *    `authFile`, `sandboxEnv`, `cwd`, `allowedHttpHosts`) travels as an explicit
 *    argument, and issue #215 made that true *precisely because* concurrent
 *    in-process runs share `process.env`. So N concurrent turns are safe, and
 *    this is the backend the eval harness uses. Its ceiling is 16, the widest
 *    fan-out (`site-review`'s `branches_from.max`, top 8 paired): the branches are model
 *    calls plus light probes — installs and the suite are blocked — so a lower
 *    cap only queues them behind the slowest investigator.
 *  - **`docker`** is N `docker exec`s into the one container the phase already
 *    provisioned. It stays at 6: it is the production backend, and each exec'd
 *    agent is memory inside a capped container.
 *  - **`gondolin`** boots a QEMU micro-VM per agent session, inside the harness
 *    process. That is WP5's D7 exactly, and the nearform host has no swap, a
 *    hard agent memory cap, and has wedged under memory pressure before.
 *  - **`smol` / `kubernetes`** are simply unverified for concurrent turns.
 *
 * The last three clamp to 1, which runs the branches sequentially — byte-identical
 * to the chained phases this replaced. That costs nothing today: the review
 * evidence pipeline cannot run in production at all until `lastlight-facts` is
 * in the sandbox image (WP2), and until then the only thing that fans out is the
 * eval harness on `none`.
 */
export const BACKEND_MAX_CONCURRENT: Record<SandboxBackend, number> = {
  none: 16,
  docker: 6,
  gondolin: 1,
  smol: 1,
  kubernetes: 1,
};

/**
 * A branch that died on a provider error — the agent loop caught a failed
 * model call (`error_agent`: a 404/5xx/rate-limit from the endpoint), not a
 * crash or a kill. With ten or sixteen concurrent sessions per PR these are
 * the common branch failure (2026-09-29: three OpenCode Zen "404 status code
 * (no body)" in one second, four turns into their sessions), and a second
 * attempt is cheap next to a lost site.
 */
export function isProviderError(r: { success: boolean; stopReason?: string; error?: string }): boolean {
  return !r.success && r.stopReason === "error_agent" && !isTerminated(r.error);
}


/**
 * The heading a branch's appended context file is filed under. A
 * constant rather than a literal at the call site because two tests and one
 * prompt-authoring convention all name it.
 */
export const BRANCH_CONTEXT_HEADING = "## Attached: the file this pass was seeded with";

/**
 * What a branch is told when the harness cannot read its workspace at all.
 *
 * The path goes back in the prompt, because on that backend it is the only
 * channel there is — but it goes in with the trap named. 27 of 133 measured
 * reads went to the workspace root; the model has no way to know that is wrong
 * unless it is told, and a bare path in a fenced block is what it was told
 * before.
 */
function branchContextPointer(relPath: string): string {
  return [
    BRANCH_CONTEXT_HEADING,
    "",
    `This backend's workspace is not readable from the harness, so the file could not be`,
    "attached. Open it yourself, **relative to your working directory**:",
    "",
    "```",
    relPath,
    "```",
    "",
    "Read it RELATIVE, exactly as written. Do not build an absolute path from the",
    "directory your skills came from — the skill bundle is a sibling of your working",
    "directory, one level up, and joining this path onto it resolves to a file that does",
    "not exist. If the read fails, that is a path error and not a clean family: say so,",
    "and do not report an absence you were never in a position to observe.",
    "",
  ].join("\n");
}

/**
 * Read a branch's `context_file` and return the text to APPEND to its prompt.
 *
 * **Why the harness reads it instead of the model.** In one sentence: the
 * model is handed absolute skill paths rooted at the workspace ROOT and a
 * relative artifact path rooted at the CHECKOUT, and on ~22% of branches it
 * resolved the second against the first and got ENOENT. Neither path is wrong;
 * having two bases is. Reading it here collapses them to one — the same
 * `hostAgentCwd` a bash step's shell ran in, so the phase that WROTE
 * the file and the branch that CONSUMES it cannot disagree about where it is.
 *
 * **Two outcomes, and they are never confused.** Bytes, or a loud notice naming
 * the path and saying in words that nothing was read. `null` (nobody looked)
 * must never render as `[]` (looked, found none) — that is this package's
 * founding invariant, and a branch that silently falls back to free-styling off
 * the diff is precisely that invariant broken.
 */
/** Most bytes of a branch's `context_file` the harness reads into a prompt. */
const CONTEXT_FILE_MAX_BYTES = 1024 * 1024;

function branchContextSection(
  hostAgentCwd: string,
  relPath: string,
): { text: string; ok: boolean; reason?: string } {
  // Workspace-relative only. An absolute path or a `..` escape would resolve
  // against something the workflow author did not name, which is the failure
  // this key exists to remove rather than relocate. The read itself goes
  // through agent-fs: the workspace is the agent's, so a symlink anywhere on
  // the path, a FIFO or an oversize file is refused, never followed or opened.
  const unsafe = !isSafeRelPath(relPath);

  let body: string | undefined;
  let reason: string | undefined;
  if (unsafe) {
    reason = `\`${relPath}\` is not a workspace-relative path`;
  } else {
    try {
      body = readAgentText(hostAgentCwd, relPath, { maxBytes: CONTEXT_FILE_MAX_BYTES });
      if (body === undefined) reason = "no such file";
    } catch (err: unknown) {
      reason = err instanceof Error ? err.message : String(err);
    }
  }

  if (body !== undefined && body.trim().length > 0) {
    return {
      ok: true,
      text: [
        BRANCH_CONTEXT_HEADING,
        "",
        `The contents of \`${relPath}\` are reproduced below **verbatim**. It has`,
        "already been read for you — do not open it, and do not construct a path to it.",
        "",
        body.trimEnd(),
        "",
      ].join("\n"),
    };
  }

  // The empty-file case is folded in with the unreadable one on purpose: a
  // zero-byte artifact is not a measurement either, and the seeder never writes
  // one (`renderFamilyBlock` always emits a block, including a NOT MEASURED one).
  return {
    ok: false,
    reason: reason ?? "the file was empty",
    text: [
      BRANCH_CONTEXT_HEADING,
      "",
      `**NOT AVAILABLE.** \`${relPath}\` could not be read by the harness` +
        (reason ? ` (${reason})` : "") +
        ".",
      "",
      "This is a HARNESS failure, not a finding. The deterministic layer is supposed to",
      "write this file before this pass runs, and it always writes one — including when it",
      "has nothing to say, in which case the file says so in those words. So its absence",
      "means the seeding step did not run or did not survive, NOT that there is nothing to",
      "check on this axis.",
      "",
      "Record that fact FIRST, as the first line of your output file:",
      "",
      '  {"status": "NOT_SEEDED", "claim": "the obligations file was not delivered to this pass"}',
      "",
      "`NOT_SEEDED` and `NOT_MEASURED` are DIFFERENT facts and must not be swapped: the",
      "second says the deterministic layer looked and could not measure this axis, the first",
      "says its answer never reached you. Then work the diff for this family's question",
      "directly, and say in your summary that you did so unseeded. Nothing downstream may",
      "read this pass as evidence that this family is clean.",
      "",
    ].join("\n"),
  };
}

/**
 * The text a branch's `context_file` appends to its prompt, for the
 * durable `site-review` fan-out: the file's bytes
 * read from `hostAgentCwd`, or the loud NOT AVAILABLE notice, or, with no
 * host-readable workspace (`hostAgentCwd` undefined), the pointer that names
 * the relative path.
 */
export function branchContextAppendix(
  hostAgentCwd: string | undefined,
  relPath: string,
  where: { phase: string; branch: string },
): string {
  if (hostAgentCwd === undefined) {
    log.info("backend has no host-readable workspace — the branch is given the path instead", { ...where, path: relPath });
    return branchContextPointer(relPath);
  }
  const section = branchContextSection(hostAgentCwd, relPath);
  if (section.ok) log.debug("attached a fan-out branch's context file", { ...where, path: relPath });
  else {
    log.warn("fan-out branch context file could not be read — the pass runs UNSEEDED", {
      ...where,
      path: relPath,
      hostAgentCwd,
      reason: section.reason,
    });
  }
  return section.text;
}

/**
 * The most gate output a re-run prompt carries. `discharge` already bounds its
 * own listing; this only stops an arbitrary gate from flooding the prompt.
 */
const MAX_GATE_OUTPUT_CHARS = 8000;

/**
 * The section appended to a branch's prompt when its gate did not close.
 *
 * Appended LAST, after the branch's own prompt and context file, so the six
 * branches keep sharing one cached prefix (§D4) and the re-run shares the first
 * attempt's prefix too.
 *
 * The instruction is to EDIT, not only append: a row flagged for a missing
 * `evidence` record stays flagged however many corrected copies follow it. That
 * is safe at this stage — hypothesis ids are assigned by position at ingest,
 * after the survey, and nothing has cited one yet.
 */
export function gateRetrySection(command: string, output: string): string {
  const trimmed = output.trim();
  const shown =
    trimmed.length > MAX_GATE_OUTPUT_CHARS
      ? `${trimmed.slice(0, MAX_GATE_OUTPUT_CHARS)}\n… (truncated)`
      : trimmed || "(the check printed nothing — it exited non-zero)";
  return [
    "## Your exit check did not pass — second and final attempt",
    "",
    "You already ran this pass once, in this workspace, and your output files are still there. The check below then ran and did NOT pass. Fix exactly what its output names, and nothing else:",
    "",
    "- Rows you already wrote stay. Fix a flagged row IN PLACE (for example, add its missing `evidence` record) rather than appending a corrected copy; add new rows only for what is unanswered.",
    "- Do not redo work the check did not flag.",
    "- Run the check yourself before you stop — it must exit 0.",
    "",
    "The check:",
    "",
    "```bash",
    command,
    "```",
    "",
    "What it printed:",
    "",
    "```",
    shown,
    "```",
  ].join("\n");
}
