/**
 * Sandbox profiles on the deploy host (issue #179): `lastlight server update`
 * (and `server build`) make every profile in the overlay's `sandbox.profiles`
 * available to the harness under the image name it will ask for.
 *
 * - A `tools`/`apt` profile is BUILT here, in two stages, on top of the stock
 *   `lastlight-sandbox:latest` this same update just put in place: stage 1
 *   installs (`renderProfileInstallDockerfile`), stage 2 bakes the installed
 *   tools' environment as plain `ENV` (`renderProfileEnvDockerfile`), so nothing
 *   at run time invokes mise. Tagged `lastlight-sandbox-profile-<name>:latest`
 *   and labelled with its build hash: an unchanged profile on an unchanged base
 *   is not rebuilt.
 * - An `image:` profile is PULLED.
 *
 * Either way the result is then checked against the sandbox contract
 * (`PROFILE_CONTRACT_SCRIPT`), so an image that can't run a phase fails the
 * deploy, not its first run.
 *
 * Docker is reached through {@link ProfileDocker}, never directly, so the
 * planning and ordering are unit-testable with scripted docker replies.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readOverlaySandboxProfiles } from "lastlight-shared/core-pin";
import {
  PROFILE_BASE_IMAGE,
  PROFILE_CONTRACT_SCRIPT,
  PROFILE_HASH_LABEL,
  profileBuildHash,
  profileLocalImage,
  profileToolEnv,
  renderProfileEnvDockerfile,
  renderProfileInstallDockerfile,
  type SandboxProfile,
} from "lastlight-shared/sandbox-profiles";

export interface ProfileDocker {
  /** Run a command, streaming its output under a header; rejects on failure. */
  run(label: string, cmd: string, args: string[]): Promise<void>;
  /** Run a command quietly and return stdout, or null when it failed. */
  capture(cmd: string, args: string[]): Promise<string | null>;
  log(message: string): void;
}

const stageTag = (name: string) => `lastlight-sandbox-profile-${name}:stage1`;

/** Build one `tools`/`apt` profile, unless its labelled hash says it's current. */
async function buildProfile(docker: ProfileDocker, profile: SandboxProfile, baseId: string): Promise<void> {
  const tag = profileLocalImage(profile.name);
  const hash = profileBuildHash(profile, baseId);
  const current = await docker.capture("docker", [
    "image",
    "inspect",
    "-f",
    `{{index .Config.Labels "${PROFILE_HASH_LABEL}"}}`,
    tag,
  ]);
  if (current?.trim() === hash) {
    docker.log(`sandbox profile ${profile.name}: up to date (${tag})`);
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lastlight-profile-${profile.name}-`));
  try {
    const install = path.join(dir, "Dockerfile.install");
    fs.writeFileSync(install, renderProfileInstallDockerfile(profile));
    await docker.run(`Build sandbox profile ${profile.name} (install)`, "docker", [
      "build", "-t", stageTag(profile.name), "-f", install, dir,
    ]);

    let env: Record<string, string> = {};
    if (profile.tools.length > 0) {
      const out = await docker.capture("docker", [
        "run", "--rm", "--entrypoint", "mise", stageTag(profile.name), "env", "--json",
      ]);
      if (out === null) throw new Error(`sandbox profile ${profile.name}: could not read the installed tools' environment (mise env)`);
      env = profileToolEnv(JSON.parse(out) as Record<string, unknown>);
    }
    const final = path.join(dir, "Dockerfile.env");
    fs.writeFileSync(final, renderProfileEnvDockerfile(stageTag(profile.name), env, hash));
    await docker.run(`Build sandbox profile ${profile.name}`, "docker", ["build", "-t", tag, "-f", final, dir]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    // Untag the install stage; its layers stay as the final image's parent.
    await docker.capture("docker", ["rmi", stageTag(profile.name)]);
  }
}

/** Check a profile image still provides what the harness needs to run a phase in it. */
async function checkContract(docker: ProfileDocker, name: string, image: string): Promise<void> {
  // The script runs in a subshell and its status is ECHOED, so `sh` itself
  // exits 0 and the failure reason reaches us: the host's capture returns null
  // on any non-zero exit, which would drop the one line saying what's missing.
  const out = await docker.capture("docker", [
    "run", "--rm", "--entrypoint", "sh", image, "-c",
    `(\n${PROFILE_CONTRACT_SCRIPT}\n) 2>&1; echo "${CONTRACT_STATUS}$?"`,
  ]);
  const lines = (out ?? "").trim().split("\n");
  const status = lines.pop() ?? "";
  if (status === `${CONTRACT_STATUS}0`) return;
  const reason = out === null
    ? "the image could not be started"
    : status.startsWith(CONTRACT_STATUS) ? (lines.pop() ?? "the contract check failed") : status || "no output";
  throw new Error(
    `sandbox profile ${name}: ${image} cannot run a Last Light phase (${reason}).` +
      ` Build it FROM ghcr.io/nearform/lastlight-sandbox (see \`lastlight fork sandbox\`).`,
  );
}

/** The last line of the contract check: this prefix and the script's exit status. */
export const CONTRACT_STATUS = "lastlight-contract-exit=";

/**
 * Make every overlay profile available on this host. Runs after the stock
 * sandbox image is in place (a built profile layers on it). Throws on the first
 * failure, naming the profile; a profile built by an earlier update keeps its
 * image until one succeeds.
 */
export async function ensureSandboxProfiles(docker: ProfileDocker, overlayDir: string): Promise<void> {
  const cfg = readOverlaySandboxProfiles(overlayDir);
  const profiles = Object.values(cfg.profiles);
  if (profiles.length === 0) return;

  const built = profiles.filter((p) => !p.image);
  let baseId = "";
  if (built.length > 0) {
    baseId = (await docker.capture("docker", ["image", "inspect", "-f", "{{.Id}}", PROFILE_BASE_IMAGE]))?.trim() ?? "";
    if (!baseId) throw new Error(`sandbox profiles need ${PROFILE_BASE_IMAGE} on this host, and it is missing`);
  }

  for (const profile of profiles) {
    if (profile.image) {
      await docker.run(`Pull sandbox profile ${profile.name}`, "docker", ["pull", profile.image]);
      await checkContract(docker, profile.name, profile.image);
    } else {
      await buildProfile(docker, profile, baseId);
      await checkContract(docker, profile.name, profileLocalImage(profile.name));
    }
  }
}
