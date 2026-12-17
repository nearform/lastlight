/**
 * The YAML `requires_sandbox` / `sandbox_image: qa` gate as a recorded step
 * (#435 Phase 2). A YAML phase whose backend is not the running one, or that
 * needs the browser-QA image on a docker host that has not built it, is
 * skipped without failing the run; a port asks this first and skips its step
 * (with `phaseNotes(…).skipped()`) on `false`.
 *
 * The answer reads the live host (`ctx.host`, which core fills from the
 * deployment's sandbox backend and `qaImageAvailable()`), so it is ONE recorded
 * step, `<name>:available`: a run resumed on a host that has since gained or
 * lost the image keeps the answer it started with.
 */
import type { WorkflowContext } from "lastlight-workflow-engine/durable";

export interface SandboxRequirement {
  /** The backend the step needs (`requires_sandbox`). */
  requires: "docker" | "gondolin" | "none";
  /** `qa`: also needs the browser-QA image, checked on docker (`sandbox_image: qa`). */
  image?: "qa";
}

/**
 * Whether the step `name` can run here. Pass `name` as a literal so the graph
 * names the node. Fails the step (loudly) when the app wired no host facts.
 */
export function sandboxAvailable(ctx: WorkflowContext<unknown>, name: string, req: SandboxRequirement): Promise<boolean> {
  return ctx.step(`${name}:available`, async () => {
    const host = ctx.host;
    if (!host) throw new Error(`sandboxAvailable("${name}"): no host facts wired (WorkflowServices.host)`);
    const reason = sandboxUnavailableReason(host, req);
    if (reason) ctx.log.info("step skipped", { step: name, reason });
    return reason === undefined;
  });
}

/**
 * Why a step with requirement `req` cannot run on `host`, in words a checklist
 * reader can act on (#509), or undefined when it can. As the YAML scheduler:
 * the image is only checked on docker.
 */
export function sandboxUnavailableReason(
  host: NonNullable<WorkflowContext<unknown>["host"]>,
  req: SandboxRequirement,
): string | undefined {
  if (host.sandbox !== req.requires) return `needs the ${req.requires} sandbox; this host runs ${host.sandbox}`;
  if (req.image === "qa" && host.sandbox === "docker" && !host.qaImageAvailable()) {
    return "the browser-QA image (lastlight-sandbox-qa) is not built on this host";
  }
  return undefined;
}
