import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";

// config.ts warns through the pino logger; mock it so stderr stays quiet and the
// warning can be inspected (same pattern as policy-blocks-boot.test.ts).
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

// The Jira connector config (issue #501): non-secret behaviour from the YAML
// `jira:` block (fail-soft), credentials from `JIRA_*` env (fail-hard when
// enabled). Default is inert.

function overlayWith(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lastlight-jira-config-"));
  writeFileSync(join(dir, "config.yaml"), yaml);
  return dir;
}

function stubCreds(): void {
  vi.stubEnv("JIRA_SITE_URL", "https://acme.atlassian.net/");
  vi.stubEnv("JIRA_EMAIL", "bot@acme.com");
  vi.stubEnv("JIRA_API_TOKEN", "tok-123");
  vi.stubEnv("JIRA_WEBHOOK_SECRET", "0123456789abcdef-jira");
}

describe("loadConfig — jira", () => {
  beforeEach(() => {
    vi.stubEnv("GITHUB_APP_ID", "");
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    vi.stubEnv("LASTLIGHT_MODEL", "");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", "");
    vi.stubEnv("JIRA_SITE_URL", "");
    vi.stubEnv("JIRA_EMAIL", "");
    vi.stubEnv("JIRA_API_TOKEN", "");
    vi.stubEnv("JIRA_WEBHOOK_SECRET", "");
    vi.stubEnv("JIRA_CLOUD_ID", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  it("is inert by default — no overlay, no env", () => {
    expect(loadConfig().jira).toBeUndefined();
  });

  it("stays inert when enabled is not set, even with credentials present", () => {
    stubCreds();
    expect(loadConfig().jira).toBeUndefined();
  });

  it("assembles from env + YAML when enabled, trimming the site-url slash", () => {
    stubCreds();
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith(
        "jira:\n" +
          "  enabled: true\n" +
          "  triggerLabel: ll\n" +
          "  allowedAccountIds: [acc-1, acc-2]\n" +
          "  projects:\n" +
          "    PROJ: { repo: acme/api, components: { Backend: acme/svc } }\n" +
          "  transitions: { started: In Progress, merged: Done }\n" +
          "  webhook: { url: https://ll.example/webhooks/jira, name: ll-prod }\n",
      ),
    );
    const jira = loadConfig().jira;
    expect(jira).toBeDefined();
    expect(jira!.siteUrl).toBe("https://acme.atlassian.net");
    expect(jira!.email).toBe("bot@acme.com");
    expect(jira!.apiToken).toBe("tok-123");
    expect(jira!.webhookSecret).toBe("0123456789abcdef-jira");
    expect(jira!.triggerLabel).toBe("ll");
    expect(jira!.allowedAccountIds).toEqual(["acc-1", "acc-2"]);
    expect(jira!.projects).toEqual({ PROJ: { repo: "acme/api", components: { Backend: "acme/svc" } } });
    expect(jira!.transitions).toEqual({ started: "In Progress", merged: "Done" });
    expect(jira!.webhook).toEqual({
      url: "https://ll.example/webhooks/jira",
      name: "ll-prod",
    });
    // cloudId is only for the scoped-token gateway path — absent here.
    expect(jira!.cloudId).toBeUndefined();
  });

  it("carries JIRA_CLOUD_ID when set (the scoped-token path)", () => {
    stubCreds();
    vi.stubEnv("JIRA_CLOUD_ID", "cid-abc");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("jira:\n  enabled: true\n"));
    expect(loadConfig().jira!.cloudId).toBe("cid-abc");
  });

  it("defaults the trigger label when the YAML omits it", () => {
    stubCreds();
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("jira:\n  enabled: true\n"));
    expect(loadConfig().jira!.triggerLabel).toBe("lastlight");
  });

  it("fails the boot on a trigger label it could never match: whitespace, or wrapped in brackets", () => {
    stubCreds();
    for (const [label, why] of [["ready for ai", /whitespace/], ['"[lastlight]"', /wrapped in brackets/]] as const) {
      vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith(`jira:\n  enabled: true\n  triggerLabel: ${label}\n`));
      expect(() => loadConfig(), label).toThrow(why);
    }
    // Brackets or a comma inside a label are fine; only a whole-label wrap is ambiguous.
    for (const label of ["ai-[ready]", "foo,bar", "lastlight"]) {
      vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith(`jira:\n  enabled: true\n  triggerLabel: "${label}"\n`));
      expect(loadConfig().jira!.triggerLabel, label).toBe(label);
    }
  });

  it("fails the boot when enabled with a credential missing", () => {
    vi.stubEnv("JIRA_SITE_URL", "https://acme.atlassian.net");
    vi.stubEnv("JIRA_EMAIL", "bot@acme.com");
    vi.stubEnv("JIRA_API_TOKEN", "tok-123");
    // JIRA_WEBHOOK_SECRET deliberately unset.
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("jira:\n  enabled: true\n"));
    expect(() => loadConfig()).toThrow(/JIRA_WEBHOOK_SECRET/);
  });

  it("fails the boot when the webhook secret is only whitespace", () => {
    stubCreds();
    vi.stubEnv("JIRA_WEBHOOK_SECRET", "   ");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("jira:\n  enabled: true\n"));
    expect(() => loadConfig()).toThrow(/JIRA_WEBHOOK_SECRET/);
  });

  it("uses the webhook secret as given, untrimmed", () => {
    stubCreds();
    vi.stubEnv("JIRA_WEBHOOK_SECRET", " s3cret-0123456789abcdef ");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("jira:\n  enabled: true\n"));
    expect(loadConfig().jira!.webhookSecret).toBe(" s3cret-0123456789abcdef ");
  });

  it.each([
    ["the template's placeholder", "..."],
    ["a change-me placeholder", "change-me-to-a-long-random-value"],
    ["a value shorter than 16 characters", "short-secret"],
  ])("fails the boot when the webhook secret is %s", (_name, value) => {
    stubCreds();
    vi.stubEnv("JIRA_WEBHOOK_SECRET", value);
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("jira:\n  enabled: true\n"));
    expect(() => loadConfig()).toThrow(/JIRA_WEBHOOK_SECRET/);
  });

  describe("webhook: url + name are set together", () => {
    function withWebhook(webhookYaml: string, enabled = true): void {
      stubCreds();
      vi.stubEnv(
        "LASTLIGHT_OVERLAY_DIR",
        overlayWith(`jira:\n  enabled: ${enabled}\n  webhook: ${webhookYaml}\n`),
      );
    }

    it("loads with neither set — no managed webhook (e.g. registered in the Jira UI)", () => {
      withWebhook("{}");
      expect(loadConfig().jira!.webhook).toEqual({ url: null, name: null });
    });

    it("loads with both set", () => {
      withWebhook("{ url: https://ll.example/webhooks/jira, name: ll-prod }");
      const wh = loadConfig().jira!.webhook;
      expect(wh.url).toBe("https://ll.example/webhooks/jira");
      expect(wh.name).toBe("ll-prod");
    });

    it("fails the boot on a url without a name", () => {
      withWebhook("{ url: https://ll.example/webhooks/jira }");
      expect(() => loadConfig()).toThrow(/jira\.webhook\.name is required/);
    });

    it("treats a blank name as missing", () => {
      withWebhook("{ url: https://ll.example/webhooks/jira, name: '   ' }");
      expect(() => loadConfig()).toThrow(/jira\.webhook\.name is required/);
    });

    it("fails the boot on a non-https url", () => {
      withWebhook("{ url: http://ll.example/webhooks/jira, name: ll-prod }");
      expect(() => loadConfig()).toThrow(/must be https/);
    });

    it("fails the boot on a trailing slash — the strict route would 404 every delivery", () => {
      withWebhook("{ url: https://ll.example/webhooks/jira/, name: ll-prod }");
      expect(() => loadConfig()).toThrow(/must not end with "\/"/);
    });

    it("a bare origin isn't a trailing-slash error", () => {
      withWebhook("{ url: https://ll.example, name: ll-prod }");
      expect(loadConfig().jira!.webhook.url).toBe("https://ll.example");
    });

    it("fails the boot on a malformed url", () => {
      withWebhook("{ url: not-a-url, name: ll-prod }");
      expect(() => loadConfig()).toThrow(/not a valid URL/);
    });

    it("ignores a name without a url", () => {
      withWebhook("{ name: ll-prod }");
      expect(loadConfig().jira!.webhook).toEqual({ url: null, name: "ll-prod" });
    });

    it("warns that autoSync is not yet implemented when an overlay still sets it", () => {
      warnSpy.mockClear();
      withWebhook("{ url: https://ll.example/webhooks/jira, name: ll-prod, autoSync: true }");
      const wh = loadConfig().jira!.webhook;
      expect(wh).toEqual({ url: "https://ll.example/webhooks/jira", name: "ll-prod" });
      const said = warnSpy.mock.calls.find(
        (c) => typeof c[0] === "string" && c[0].includes("jira.webhook.autoSync"),
      );
      expect(said?.[0]).toMatch(/not yet implemented and is ignored/);
    });

    it("says nothing about autoSync when the overlay doesn't set it", () => {
      warnSpy.mockClear();
      withWebhook("{ url: https://ll.example/webhooks/jira, name: ll-prod }");
      loadConfig();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("autoSync"))).toBe(false);
    });

    it("doesn't validate the webhook block while jira is disabled", () => {
      withWebhook("{ url: https://ll.example/webhooks/jira }", false);
      expect(() => loadConfig()).not.toThrow();
      expect(loadConfig().jira).toBeUndefined();
    });
  });

  it("drops malformed non-secret entries rather than failing boot (fail-soft)", () => {
    stubCreds();
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith(
        "jira:\n" +
          "  enabled: true\n" +
          "  allowedAccountIds: [good, 42, '']\n" +
          "  projects:\n" +
          "    GOOD: { repo: acme/api }\n" +
          "    NOREPO: { components: { X: acme/x } }\n",
      ),
    );
    const jira = loadConfig().jira!;
    // The numeric and empty entries are dropped; the string one survives.
    expect(jira.allowedAccountIds).toEqual(["good"]);
    // The repo-less project is dropped; the valid one survives.
    expect(jira.projects).toEqual({ GOOD: { repo: "acme/api" } });
  });
});
