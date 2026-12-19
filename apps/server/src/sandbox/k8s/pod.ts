import type { V1Container, V1Pod } from "@kubernetes/client-node";
import { EGRESS_POLICY_LABEL, type EgressMode } from "./egress-policy.js";
import { SKILLS_MOUNT_DIR } from "./skill-bundle.js";
import type { RunId } from "./run-id.js";
import type { KubernetesResources } from "../../config/config.js";

/**
 * Where the agent container finds the prompt: an in-memory emptyDir, so the
 * run script can unlink the file before agentic-pi reads it (a Secret volume
 * is read-only). See {@link PROMPT_INIT_CONTAINER} and `run-agent-script.ts`.
 */
export const PROMPT_MOUNT_DIR = "/lastlight";
export const PROMPT_FILE = `${PROMPT_MOUNT_DIR}/prompt`;
/** Where the prompt Secret is mounted — in the prompt-init container ONLY. */
export const PROMPT_SECRET_MOUNT_DIR = "/lastlight-secret";
/** The init container that copies the prompt Secret into the emptyDir. */
export const PROMPT_INIT_CONTAINER = "prompt-init";

/**
 * Resource requests AND limits stamped on every sandbox container. Requests
 * let the scheduler bin-pack and a compute `ResourceQuota` meter the pod.
 * Limits bound what one run can take from a shared node: memory (default 8Gi,
 * the docker backend's `--memory 8g`), ephemeral storage (default 10Gi: the
 * container layer, logs and emptyDir volumes, so a run can't fill the node's
 * disk), and CPU only when configured (docker sets no CPU cap either). All are
 * `sandbox.kubernetes.resources` / `LASTLIGHT_K8S_*_LIMIT`
 * (`resolveKubernetesConfig`). The per-namespace concurrency ceiling stays the
 * `ResourceQuota`'s job (see the Concurrency section of `spec/09-sandbox.md`).
 *
 * The `agent` container carries the real workload; init containers (clone /
 * skills / prompt) are short and light, so they keep small requests but share
 * the agent's limits (a large clone must not be OOM-killed under a smaller
 * cap). Under quota accounting a pod's effective request per resource is
 * `max(largest init container, sum of app containers)`, so the smaller init
 * requests never inflate the pod's metered cost above the agent's.
 */
export const DEFAULT_SANDBOX_RESOURCES: KubernetesResources = {
  requests: { cpu: "250m", memory: "512Mi", ephemeralStorage: "1Gi" },
  limits: { memory: "8Gi", ephemeralStorage: "10Gi" },
};
export const SANDBOX_INIT_REQUESTS = { cpu: "100m", memory: "128Mi" } as const;

/** Label stamping a sandbox Pod/PVC with the run that owns it — the selector
 *  `reclaimSandbox` (Plan 5) matches on to find a run's objects. `pvc.ts`
 *  reuses this same constant so both objects carry an identical key. */
export const RUN_ID_LABEL = "lastlight.io/run-id";

/** Fixed in-pod mount root for the "workspace" volume — always the PVC/emptyDir
 *  ROOT, independent of `cwd` (which may be a `<root>/<repo>` subdir once a
 *  pre-clone init container has populated it). The clone initContainer mounts
 *  the same volume at this same path (see `kubernetes-sandbox.ts`), so the
 *  checkout it writes at `<WORKSPACE_DIR>/<repo>` lands exactly where the main
 *  container's `workingDir` expects it — mounting the volume at `cwd` instead
 *  would nest the checkout one level too deep. */
export const WORKSPACE_DIR = "/home/agent/workspace";

export interface PodSpecInput {
  name: string;
  namespace: string;
  image: string;
  command: string[];
  /** Name of the per-run creds Secret (see `secret.ts`); env arrives via
   *  `envFrom`, never inline (inline env is `kubectl get pod -o yaml`-visible). */
  envFromSecret: string;
  cwd: string;
  activeDeadlineSeconds: number;
  runAsUser: number;
  /**
   * Name of the per-run prompt Secret. When set, a `prompt-init` container
   * copies its `prompt` key into an in-memory emptyDir at `PROMPT_FILE`, which
   * the agent's run script unlinks before agentic-pi reads it from stdin. The
   * agent container never mounts the Secret itself: the prompt opens with the
   * stdin secrets frame (pi MCP / OAuth secrets), and the model's shell runs
   * as the same user in that container.
   */
  promptSecret?: string;
  /** PVC-backed (per-(repo,PR), pre-cloned by an initContainer) or emptyDir
   *  (ephemeral, no pre-clone) workspace. */
  workspace: { kind: "pvc"; claimName: string } | { kind: "emptyDir" };
  /** Runs before the "agent" container — currently just the minimal git clone
   *  (Task 5). Each gets the creds Secret's `envFrom` attached here so it
   *  shares the main container's `GIT_CONFIG_*` git auth. */
  initContainers?: V1Container[];
  /**
   * Dependency-service sidecars (`docs/plans/sandbox-services`), already fully formed by
   * `buildServiceContainers`.
   *
   * A SEPARATE input from {@link initContainers} on purpose. The mapping below stamps the
   * run's creds Secret and the init resource requests onto every entry of that array —
   * correct for a clone/skills init container, catastrophic for a service, which would
   * then receive the run's `GITHUB_TOKEN` and provider keys. These are appended AFTER
   * that map, untouched.
   */
  services?: V1Container[];
  /** Selects which CiliumNetworkPolicy governs this pod's egress — `strict`
   *  (the allowlist) or `open` (an `unrestricted_egress` phase). Stamped as the
   *  `egress-policy` label the policy's endpointSelector matches. */
  egressPolicy: EgressMode;
  /** When set, add a `skills` emptyDir shared with the skills initContainer and
   *  mount it at SKILLS_MOUNT_DIR in the agent container (the initContainer,
   *  passed in `initContainers`, unpacks the fetched bundle into it). */
  skillsMount?: boolean;
  /** Run identity (see `run-id.ts`); when set, its `matchLabels()` is stamped
   *  onto the Pod so `reclaimSandbox` (Plan 5) can select it back by the same
   *  label (F7 — stamp/select symmetry, enforced by `RunId` rather than by
   *  convention). */
  runId?: RunId;
  /** Requests and limits; {@link DEFAULT_SANDBOX_RESOURCES} when omitted. */
  resources?: KubernetesResources;
}

/** A quantity map in the API's key spelling (`ephemeral-storage`), skipping unset keys. */
function k8sQuantities(q: { cpu?: string; memory: string; ephemeralStorage: string }): Record<string, string> {
  return {
    ...(q.cpu !== undefined ? { cpu: q.cpu } : {}),
    memory: q.memory,
    "ephemeral-storage": q.ephemeralStorage,
  };
}

/**
 * Requests for a container that gets the sandbox limits but keeps its own
 * small requests (init containers, service sidecars). A resource with a limit
 * and no request would have its request DEFAULTED to the limit by the API
 * server, so a 10Gi ephemeral-storage limit would reserve 10Gi per sidecar;
 * each such resource gets an explicit zero request instead.
 */
function ownRequests(
  requests: Record<string, unknown> | undefined,
  limits: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(requests ?? {})) out[k] = String(v);
  for (const k of Object.keys(limits)) if (!(k in out)) out[k] = "0";
  return out;
}

export function buildPodManifest(i: PodSpecInput): V1Pod {
  const resources = i.resources ?? DEFAULT_SANDBOX_RESOURCES;
  const limits = k8sQuantities(resources.limits);
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: i.name,
      namespace: i.namespace,
      labels: {
        "app.kubernetes.io/managed-by": "lastlight",
        "lastlight.io/component": "sandbox",
        [EGRESS_POLICY_LABEL]: i.egressPolicy,
        ...(i.runId ? i.runId.matchLabels() : {}),
      },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: i.activeDeadlineSeconds,
      automountServiceAccountToken: false, // an agent needs no k8s API access
      // Absolute-first lookups: the strict DNS policy answers only allowlisted
      // names, so a name must not be asked with each search domain appended
      // first (`egress-policy.ts` dnsEgressRule).
      dnsConfig: { options: [{ name: "ndots", value: "1" }] },
      securityContext: {
        runAsNonRoot: true,
        runAsUser: i.runAsUser,
        // Chown mounted volumes to this group and add the process to it, so a
        // non-root process can write the RWO PVC — which mounts root-owned, so
        // without this the clone initContainer fails to create the checkout dir
        // ("could not create work tree dir: Permission denied"). Reuses the
        // runAsUser value as the group id (a standard non-root idiom).
        fsGroup: i.runAsUser,
        // Skip the recursive chown when the volume's group already matches —
        // matters on a REUSED PVC (Plan 2 deferral): without it every run pays
        // a slow recursive chown over the whole checkout just to re-confirm
        // ownership it already has.
        fsGroupChangePolicy: "OnRootMismatch",
        seccompProfile: { type: "RuntimeDefault" },
      },
      volumes: [
        i.workspace.kind === "pvc"
          ? { name: "workspace", persistentVolumeClaim: { claimName: i.workspace.claimName } }
          : { name: "workspace", emptyDir: {} },
        ...(i.promptSecret
          ? [
              {
                name: "prompt-secret",
                secret: {
                  secretName: i.promptSecret,
                  items: [{ key: "prompt", path: "prompt" }],
                },
              },
              { name: "prompt", emptyDir: { medium: "Memory" } },
            ]
          : []),
        ...(i.skillsMount ? [{ name: "skills", emptyDir: {} }] : []),
      ],
      ...(i.initContainers?.length || i.services?.length || i.promptSecret
        ? {
            initContainers: [
              ...(i.initContainers ?? []).map((c) => ({
                ...c,
                envFrom: [{ secretRef: { name: i.envFromSecret } }],
                resources: { requests: ownRequests(SANDBOX_INIT_REQUESTS, limits), limits },
              })),
              // No creds Secret: it only copies the prompt file.
              ...(i.promptSecret ? [promptInitContainer(i.image, limits)] : []),
              // Appended after the map above so a service never receives the run's
              // credentials Secret, and keeps its own resource requests. It
              // gets the sandbox limits: it runs a repo-chosen image the agent
              // can drive.
              ...(i.services ?? []).map((c) => ({
                ...c,
                resources: { requests: ownRequests(c.resources?.requests, limits), limits },
              })),
            ],
          }
        : {}),
      containers: [
        {
          name: "agent",
          image: i.image,
          command: i.command,
          workingDir: i.cwd,
          resources: { requests: k8sQuantities(resources.requests), limits },
          // env now arrives from the per-run creds Secret — never inline (kubectl-visible).
          envFrom: [{ secretRef: { name: i.envFromSecret } }],
          volumeMounts: [
            { name: "workspace", mountPath: WORKSPACE_DIR },
            ...(i.promptSecret ? [{ name: "prompt", mountPath: PROMPT_MOUNT_DIR }] : []),
            ...(i.skillsMount ? [{ name: "skills", mountPath: SKILLS_MOUNT_DIR }] : []),
          ],
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
        },
      ],
    },
  };
}

/**
 * Copies the prompt Secret into the in-memory `prompt` emptyDir, mode 0600, so
 * the agent container gets a file it can delete and never sees the Secret.
 */
function promptInitContainer(image: string, limits: Record<string, string>): V1Container {
  return {
    name: PROMPT_INIT_CONTAINER,
    image,
    command: ["sh", "-c", `cp ${PROMPT_SECRET_MOUNT_DIR}/prompt ${PROMPT_FILE} && chmod 600 ${PROMPT_FILE}`],
    resources: { requests: ownRequests(SANDBOX_INIT_REQUESTS, limits), limits },
    volumeMounts: [
      { name: "prompt-secret", mountPath: PROMPT_SECRET_MOUNT_DIR, readOnly: true },
      { name: "prompt", mountPath: PROMPT_MOUNT_DIR },
    ],
    securityContext: {
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    },
  };
}
