import { describe, it, expect } from "vitest";
import {
  buildPodManifest,
  PROMPT_FILE,
  PROMPT_INIT_CONTAINER,
  RUN_ID_LABEL,
  SANDBOX_INIT_REQUESTS,
} from "#src/sandbox/k8s/pod.js";
import { EGRESS_POLICY_LABEL } from "#src/sandbox/k8s/egress-policy.js";
import { SKILLS_MOUNT_DIR } from "#src/sandbox/k8s/skill-bundle.js";
import { RunId } from "#src/sandbox/k8s/run-id.js";

describe("buildPodManifest", () => {
  const pod = buildPodManifest({
    name: "ll-x", namespace: "lastlight-sandboxes",
    image: "ghcr.io/nearform/lastlight-sandbox:latest",
    command: ["sh", "-c", "echo hi"], envFromSecret: "ll-x-creds",
    cwd: "/home/agent/workspace", activeDeadlineSeconds: 1800,
    runAsUser: 10001, workspace: { kind: "emptyDir" }, egressPolicy: "strict",
  });
  it("targets the sandbox namespace and image", () => {
    expect(pod.metadata?.namespace).toBe("lastlight-sandboxes");
    expect(pod.spec?.containers[0].image).toBe("ghcr.io/nearform/lastlight-sandbox:latest");
  });
  it("never restarts and has a deadline", () => {
    expect(pod.spec?.restartPolicy).toBe("Never");
    expect(pod.spec?.activeDeadlineSeconds).toBe(1800);
  });
  // With the default ndots:5 every allowlisted name is first looked up with the
  // cluster search domains appended, which the strict DNS policy refuses.
  it("resolves names as absolute first (ndots 1), so the strict DNS allowlist matches them", () => {
    expect((pod.spec as any).dnsConfig).toEqual({ options: [{ name: "ndots", value: "1" }] });
  });

  it("gives the sandbox pod no service-account token", () => {
    expect(pod.spec?.automountServiceAccountToken).toBe(false);
  });
});

describe("buildPodManifest securityContext", () => {
  const pod = buildPodManifest({
    name: "ll-x", namespace: "lastlight-sandboxes",
    image: "ghcr.io/yo61/lastlight-sandbox:latest",
    command: ["sh", "-c", "echo hi"], envFromSecret: "ll-x-creds",
    cwd: "/home/agent/workspace", activeDeadlineSeconds: 1800,
    runAsUser: 10001, workspace: { kind: "emptyDir" }, egressPolicy: "strict",
  });
  it("sets a restricted-compliant pod securityContext", () => {
    expect(pod.spec?.securityContext?.runAsNonRoot).toBe(true);
    expect(pod.spec?.securityContext?.runAsUser).toBe(10001);
    expect(pod.spec?.securityContext?.fsGroup).toBe(10001);
    expect(pod.spec?.securityContext?.seccompProfile?.type).toBe("RuntimeDefault");
  });
  it("sets a restricted-compliant container securityContext", () => {
    const c = pod.spec?.containers[0];
    expect(c?.securityContext?.allowPrivilegeEscalation).toBe(false);
    expect(c?.securityContext?.capabilities?.drop).toEqual(["ALL"]);
  });
});

describe("buildPodManifest creds via envFrom", () => {
  const pod = buildPodManifest({
    name: "ll-x", namespace: "lastlight-sandboxes",
    image: "img", command: ["sh", "-c", "true"],
    envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
    activeDeadlineSeconds: 1800, runAsUser: 10001, workspace: { kind: "emptyDir" },
    egressPolicy: "strict",
  });
  it("pulls env from the creds Secret, not inline values", () => {
    const c = pod.spec?.containers[0];
    expect(c?.envFrom).toContainEqual({ secretRef: { name: "ll-x-creds" } });
    expect(c?.env).toBeUndefined();
  });
});

describe("buildPodManifest prompt mount", () => {
  it("copies the prompt Secret into a writable in-memory dir; the agent container never mounts the Secret", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "lastlight-sandboxes", image: "img",
      command: ["sh", "-c", "exec agentic-pi run --model m --sandbox none --no-session < " + PROMPT_FILE],
      envFromSecret: "ll-x-creds", promptSecret: "ll-x-prompt",
      cwd: "/home/agent/workspace", activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    const secretVol = pod.spec?.volumes?.find((v) => v.secret?.secretName === "ll-x-prompt");
    expect(secretVol?.secret?.items).toEqual([{ key: "prompt", path: "prompt" }]);
    const promptVol = pod.spec?.volumes?.find((v) => v.name === "prompt");
    expect(promptVol?.emptyDir).toEqual({ medium: "Memory" });

    const agent = pod.spec!.containers[0];
    expect(agent.volumeMounts?.some((m) => m.name === secretVol!.name)).toBe(false);
    const mount = agent.volumeMounts?.find((m) => m.name === "prompt");
    expect(mount?.mountPath).toBe("/lastlight");
    expect(mount?.readOnly).toBeFalsy();

    const init = pod.spec?.initContainers?.find((c) => c.name === PROMPT_INIT_CONTAINER);
    expect(init?.volumeMounts?.map((m) => m.name).sort()).toEqual([secretVol!.name, "prompt"].sort());
    expect(init?.command?.join(" ")).toContain(PROMPT_FILE);
    // It copies one file: no run credentials.
    expect(init?.envFrom).toBeUndefined();
  });

  it("never projects an `agents` key onto the prompt volume (agent-context moved " +
    "to the /internal/agent-context init-fetch channel — nearform#240)", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "lastlight-sandboxes", image: "img",
      command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", promptSecret: "ll-x-prompt",
      cwd: "/home/agent/workspace", activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    const vol = pod.spec?.volumes?.find((v) => v.secret?.secretName === "ll-x-prompt");
    expect(vol?.secret?.items).toEqual([{ key: "prompt", path: "prompt" }]);
  });

  it("omits the prompt volume when no promptSecret is given (runCommand path)", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "lastlight-sandboxes", image: "img",
      command: ["sh", "-c", "echo hi"], envFromSecret: "ll-x-creds",
      cwd: "/home/agent/workspace", activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    expect(pod.spec?.volumes?.some((v) => v.name === "prompt")).toBe(false);
  });
});

describe("buildPodManifest workspace", () => {
  it("backs the workspace with the PVC and attaches the init clone when kind=pvc", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "pvc", claimName: "ws-acme-web-pr12" },
      initContainers: [{ name: "clone", image: "img" }],
      egressPolicy: "strict",
    });
    const vol = pod.spec?.volumes?.find((v) => v.name === "workspace");
    expect(vol?.persistentVolumeClaim?.claimName).toBe("ws-acme-web-pr12");
    expect(pod.spec?.initContainers?.[0].name).toBe("clone");
  });
  it("uses emptyDir with no init when kind=emptyDir", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    const vol = pod.spec?.volumes?.find((v) => v.name === "workspace");
    expect(vol?.emptyDir).toBeDefined();
    expect(pod.spec?.initContainers).toBeUndefined();
  });
  it("attaches the creds Secret envFrom to the init clone container", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "pvc", claimName: "ws-acme-web-pr12" },
      initContainers: [{ name: "clone", image: "img" }],
      egressPolicy: "strict",
    });
    const init = pod.spec?.initContainers?.[0];
    expect(init?.envFrom).toContainEqual({ secretRef: { name: "ll-x-creds" } });
  });
});

describe("buildPodManifest resource requests", () => {
  const pod = buildPodManifest({
    name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
    envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
    activeDeadlineSeconds: 1800, runAsUser: 10001,
    workspace: { kind: "pvc", claimName: "ws-acme-web-pr12" },
    initContainers: [{ name: "clone", image: "img" }],
    egressPolicy: "strict",
  });

  it("declares requests and default memory + ephemeral-storage limits on the agent container", () => {
    const agent = pod.spec?.containers?.[0];
    expect(agent?.resources?.requests).toEqual({ cpu: "250m", memory: "512Mi", "ephemeral-storage": "1Gi" });
    // Memory matches the docker backend's default cap; no CPU limit by default, as on docker.
    expect(agent?.resources?.limits).toEqual({ memory: "8Gi", "ephemeral-storage": "10Gi" });
  });

  it("declares requests on init containers and the same limits", () => {
    const init = pod.spec?.initContainers?.[0];
    // An explicit zero, or the API server would default the request to the 10Gi limit.
    expect(init?.resources?.requests).toEqual({ cpu: "100m", memory: "128Mi", "ephemeral-storage": "0" });
    expect(init?.resources?.limits).toEqual({ memory: "8Gi", "ephemeral-storage": "10Gi" });
  });

  it("uses the configured requests and limits, CPU limit included", () => {
    const configured = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, promptSecret: "ll-x-prompt",
      services: [{ name: "svc-pg", image: "postgres", resources: { requests: { cpu: "100m", memory: "256Mi" } } }],
      egressPolicy: "strict",
      resources: {
        requests: { cpu: "1", memory: "2Gi", ephemeralStorage: "2Gi" },
        limits: { cpu: "4", memory: "6Gi", ephemeralStorage: "20Gi" },
      },
    });
    const limits = { cpu: "4", memory: "6Gi", "ephemeral-storage": "20Gi" };
    expect(configured.spec?.containers[0].resources).toEqual({
      requests: { cpu: "1", memory: "2Gi", "ephemeral-storage": "2Gi" },
      limits,
    });
    for (const c of configured.spec?.initContainers ?? []) expect(c.resources?.limits).toEqual(limits);
    const svc = configured.spec?.initContainers?.find((c) => c.name === "svc-pg");
    expect(svc?.resources?.requests).toEqual({ cpu: "100m", memory: "256Mi", "ephemeral-storage": "0" });
  });
});

describe("buildPodManifest egress label", () => {
  it("stamps egress-policy=strict so the strict CiliumNetworkPolicy selects it", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    expect(pod.metadata?.labels?.[EGRESS_POLICY_LABEL]).toBe("strict");
  });
  it("stamps egress-policy=open for an unrestricted phase", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "open",
    });
    expect(pod.metadata?.labels?.[EGRESS_POLICY_LABEL]).toBe("open");
  });
});

describe("buildPodManifest skills mount", () => {
  it("adds a skills emptyDir + mounts it in the agent container when skillsMount is set", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict", skillsMount: true,
      initContainers: [{ name: "skills", image: "img" }],
    });
    const vol = pod.spec?.volumes?.find((v) => v.name === "skills");
    expect(vol?.emptyDir).toBeDefined();
    const mount = pod.spec?.containers[0].volumeMounts?.find((m) => m.name === "skills");
    expect(mount?.mountPath).toBe(SKILLS_MOUNT_DIR);
    expect(pod.spec?.initContainers?.some((c) => c.name === "skills")).toBe(true);
  });

  it("omits the skills volume when skillsMount is not set", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    expect(pod.spec?.volumes?.some((v) => v.name === "skills")).toBe(false);
    expect(pod.spec?.containers[0].volumeMounts?.some((m) => m.name === "skills")).toBe(false);
  });
});

describe("buildPodManifest run-id label + fsGroupChangePolicy", () => {
  it("labels the pod with the run id and sets OnRootMismatch when runId is given", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict", runId: RunId.from("run-42"),
    });
    expect(pod.metadata?.labels?.[RUN_ID_LABEL]).toBe("run-42");
    expect(pod.spec?.securityContext?.fsGroupChangePolicy).toBe("OnRootMismatch");
  });
  it("omits the run-id label when no runId, but still sets fsGroupChangePolicy", () => {
    const pod = buildPodManifest({
      name: "ll-x", namespace: "ns", image: "img", command: ["sh", "-c", "true"],
      envFromSecret: "ll-x-creds", cwd: "/home/agent/workspace",
      activeDeadlineSeconds: 1800, runAsUser: 10001,
      workspace: { kind: "emptyDir" }, egressPolicy: "strict",
    });
    expect(pod.metadata?.labels?.[RUN_ID_LABEL]).toBeUndefined();
    expect(pod.spec?.securityContext?.fsGroupChangePolicy).toBe("OnRootMismatch");
  });
});

describe("buildPodManifest with dependency services", () => {
  const svc = {
    name: "svc-postgres",
    image: "postgres:16-alpine",
    restartPolicy: "Always",
    resources: { requests: { cpu: "100m", memory: "256Mi" } },
    securityContext: {
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      runAsUser: 70,
    },
  };

  const base = {
    name: "ll-x", namespace: "lastlight-sandboxes",
    image: "ghcr.io/nearform/lastlight-sandbox:latest",
    command: ["sh", "-c", "echo hi"], envFromSecret: "ll-x-creds",
    cwd: "/home/agent/workspace", activeDeadlineSeconds: 1800,
    runAsUser: 10001, workspace: { kind: "emptyDir" as const }, egressPolicy: "strict" as const,
  };

  const pod = buildPodManifest({ ...base, services: [svc] });

  it("puts services in initContainers, never in containers", () => {
    // A service in `containers` would never exit (pod restartPolicy is Never), and it
    // would occupy containerStatuses[0], which pod-status.ts reads for the exit code.
    expect(pod.spec?.containers).toHaveLength(1);
    expect(pod.spec?.containers[0]!.name).toBe("agent");
    expect(pod.spec?.initContainers?.some((c) => c.name === "svc-postgres")).toBe(true);
  });

  it("never hands the run's credentials Secret to a service container", () => {
    // The initContainers map stamps envFrom onto every entry — a postgres must not
    // receive the run's GITHUB_TOKEN and provider keys.
    const svcContainer = pod.spec?.initContainers?.find((c) => c.name === "svc-postgres");
    expect(svcContainer?.envFrom).toBeUndefined();
  });

  it("keeps the service's own resource requests, not the init defaults", () => {
    const svcContainer = pod.spec?.initContainers?.find((c) => c.name === "svc-postgres");
    expect(svcContainer?.resources?.requests).toEqual({ cpu: "100m", memory: "256Mi", "ephemeral-storage": "0" });
  });

  it("still stamps creds and init requests onto real init containers", () => {
    const both = buildPodManifest({
      ...base,
      initContainers: [{ name: "clone", image: "ghcr.io/nearform/lastlight-sandbox:latest" }],
      services: [svc],
    });
    const clone = both.spec?.initContainers?.find((c) => c.name === "clone");
    expect(clone?.envFrom?.[0]?.secretRef?.name).toBe("ll-x-creds");
    expect(clone?.resources?.requests).toEqual({ ...SANDBOX_INIT_REQUESTS, "ephemeral-storage": "0" });
  });

  it("emits no initContainers block when there are neither", () => {
    expect(buildPodManifest(base).spec?.initContainers).toBeUndefined();
  });
});
