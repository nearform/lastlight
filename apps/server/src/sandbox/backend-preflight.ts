import { existsSync } from "node:fs";
import type { SandboxBackend } from "../config/config.js";
import { SANDBOX_IMAGE, dockerReachable, localImageExists } from "./images.js";

/**
 * The boot-time check of the configured sandbox backend.
 *
 * docker is the packaged backend. A host that cannot reach the Docker daemon,
 * or has no sandbox image, would otherwise boot and then fail every agent phase
 * one by one; refusing the boot names the problem once, with the way out.
 *
 * gondolin and none run agent tooling in the harness process (file search, the
 * GitHub tools, host git, command phases), so they are for local development
 * and evals. They keep working anywhere, but say so when the process looks like
 * a production deployment (inside a container, or NODE_ENV=production).
 *
 * smol and kubernetes are not checked here: each has its own provisioning
 * errors, and kubernetes has no Docker daemon at all.
 */

/** The host probes the check reads; tests pass their own. */
export interface SandboxHostProbes {
  /** The Docker daemon answers (`docker info`). */
  dockerReachable(): boolean;
  /** `image` is in this host's local image store. */
  imageExists(image: string): boolean;
  /** This process runs inside a container. */
  inContainer(): boolean;
  /** The Docker socket is present at /var/run/docker.sock. Absent: treated as not mounted. */
  dockerSocketMounted?(): boolean;
}

export const DOCKER_SOCKET_PATH = "/var/run/docker.sock";

export const defaultSandboxHostProbes: SandboxHostProbes = {
  dockerReachable,
  imageExists: localImageExists,
  inContainer: () => existsSync("/.dockerenv"),
  dockerSocketMounted: () => existsSync(DOCKER_SOCKET_PATH),
};

export type SandboxPreflight = { ok: true; warning?: string } | { ok: false; error: string };

const DEV_ALTERNATIVE =
  "For local development without Docker set LASTLIGHT_SANDBOX=gondolin (QEMU micro-VM); evals run with none.";

export function sandboxBackendPreflight(
  backend: SandboxBackend,
  env: Record<string, string | undefined> = process.env,
  probes: SandboxHostProbes = defaultSandboxHostProbes,
): SandboxPreflight {
  if (backend === "docker") {
    if (!probes.dockerReachable()) {
      return {
        ok: false,
        error:
          "Sandbox backend docker: cannot reach the Docker daemon (`docker info` failed). " +
          "Start Docker, or mount /var/run/docker.sock into the harness container. " +
          DEV_ALTERNATIVE,
      };
    }
    if (!probes.imageExists(SANDBOX_IMAGE)) {
      return {
        ok: false,
        error:
          `Sandbox backend docker: the sandbox image ${SANDBOX_IMAGE} is not on this host. ` +
          "Run `lastlight server update` (or `pnpm sandbox:build` in a checkout). " +
          DEV_ALTERNATIVE,
      };
    }
    return { ok: true };
  }
  if (backend === "gondolin" || backend === "none") {
    const warnings: string[] = [];
    const inContainer = probes.inContainer();
    if (env.NODE_ENV === "production" || inContainer) {
      warnings.push(
        `sandbox backend ${backend} runs agent tooling on the harness host; ` +
          "it is for local development and evals only; use docker in production",
      );
    }
    // Only the docker backend uses the socket. Mounted into a container whose
    // backend runs commands in-process, it hands those commands the Docker
    // daemon, which is root on the host.
    if (inContainer && probes.dockerSocketMounted?.()) {
      warnings.push(
        `the Docker socket is mounted at ${DOCKER_SOCKET_PATH} but sandbox backend ${backend} does not use it; ` +
          "anything that runs in this container can control the host's Docker daemon. Remove the mount " +
          "(a compose override that resets the agent service's volumes, `volumes: !reset`, and lists the others again)",
      );
    }
    return warnings.length ? { ok: true, warning: warnings.join("; ") } : { ok: true };
  }
  return { ok: true };
}
