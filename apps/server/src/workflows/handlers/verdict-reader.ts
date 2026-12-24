import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { BuildAssetStore } from "../../state/build-assets.js";
import { parseReviewerVerdict } from "lastlight-workflow-engine";
import type { ExecutorConfig } from "lastlight-workflow-engine";
import type { ParsedVerdict } from "lastlight-workflow-engine";
import type { VerdictArtifactReader } from "lastlight-workflow-engine";
import { readAgentText } from "../../sandbox/agent-fs.js";

/** Most of `reviewer-verdict.md` read back; the marker sits in its first lines. */
const VERDICT_MAX_BYTES = 256 * 1024;

/**
 * App-side {@link VerdictArtifactReader}: the reviewer loop's on-disk verdict
 * fallback. The reviewer's authoritative verdict lives in `reviewer-verdict.md`
 * (its OUTPUT CONTRACT), so recover it when the stdout `VERDICT:` marker is
 * missing. Server mode reads the harvested doc from the build-asset store; repo
 * mode reads the committed doc from the host checkout under `issueDir`. Returns
 * the parsed verdict only when the file actually carries a `VERDICT:` marker
 * (else undefined — we don't launder the same fragile fallback through a
 * different source).
 *
 * Coupled to the filesystem + build-asset store, hence app-side and injected.
 */
export const fileVerdictReader: VerdictArtifactReader = {
  read({ config, repo, issueDir, taskId }): (ParsedVerdict & { text?: string }) | undefined {
    let text: string | undefined;
    if (config.buildAssets === "server" && config.buildAssetsDir && config.buildAssetsKey) {
      try {
        text = new BuildAssetStore(config.buildAssetsDir).read(config.buildAssetsKey, "reviewer-verdict.md");
      } catch {
        /* fall through to the workspace copy */
      }
    }
    if (!text && issueDir) {
      // The checkout is the agent's: read through agent-fs, so a symlink on
      // the path, a FIFO or an endless file is refused, never followed,
      // opened or read whole.
      const rel = `${issueDir.replace(/\/+$/, "")}/reviewer-verdict.md`;
      try {
        text = readAgentText(resolveHostRepoDir(config, taskId, repo), rel, { maxBytes: VERDICT_MAX_BYTES, oversize: "head" });
      } catch {
        /* ignore — no recoverable verdict */
      }
    }
    if (!text) return undefined;
    const parsed = parseReviewerVerdict(text);
    // The text too, so the step can tell this turn's file from one it found (#655).
    return parsed.viaFallback ? undefined : { ...parsed, text };
  },
};

/** Host path of the run's repo checkout — mirrors sandbox/index.ts layout. */
function resolveHostRepoDir(config: ExecutorConfig, taskId: string, repo: string): string {
  const sandboxBase = resolve(config.sandboxDir || join(config.stateDir || "data", "sandboxes"));
  const workDir = join(sandboxBase, taskId);
  const repoDir = join(workDir, repo);
  if (existsSync(join(repoDir, ".lastlight", "pr-review"))) return repoDir;
  if (existsSync(join(workDir, ".lastlight", "pr-review"))) return workDir;
  return repoDir;
}
