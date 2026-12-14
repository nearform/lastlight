/**
 * The `lastlight-jira` entry point — dispatch, refusals, output and exit codes.
 * The reconcile + executor have their own tests; here `loadConfig` and
 * `runWebhookSync` are mocked so each case is just "given this config / this
 * plan, what does the CLI say and return".
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JiraConfig } from "#src/config/config.js";
import type { WebhookPlan } from "#src/engine/jira/webhook-reconcile.js";
import type { WebhookWrite } from "#src/engine/jira/webhook-sync.js";

const { loadConfigMock, runWebhookSyncMock } = vi.hoisted(() => ({
  loadConfigMock: vi.fn(),
  runWebhookSyncMock: vi.fn(),
}));

vi.mock("#src/config/config.js", async (orig) => ({
  ...(await orig<typeof import("#src/config/config.js")>()),
  loadConfig: loadConfigMock,
}));

// Keep the real credential helper; stub only the Jira-calling executor.
vi.mock("#src/engine/jira/webhook-sync.js", async (orig) => ({
  ...(await orig<typeof import("#src/engine/jira/webhook-sync.js")>()),
  runWebhookSync: runWebhookSyncMock,
}));

const { runJiraCli, EXIT_DRIFT, jiraErrorDetail, isDirectRun } = await import("#src/engine/jira/jira-cli.js");
const { JiraApiError } = await import("#src/engine/jira/client.js");

const URL = "https://ll.example.com/webhooks/jira";

function jira(over: Partial<JiraConfig> = {}): JiraConfig {
  return {
    siteUrl: "https://site.atlassian.net",
    email: "bot@acme.com",
    apiToken: "tok",
    webhookSecret: "s3cr3t",
    triggerLabel: "lastlight",
    allowedAccountIds: [],
    projects: { KAN: { repo: "acme/widgets" } },
    transitions: {},
    webhook: { url: URL, name: "ll-test" },
    ...over,
  };
}

function plan(over: Partial<WebhookPlan> = {}): WebhookPlan {
  return {
    action: "update",
    id: "42",
    name: "ll-test",
    changed: [],
    duplicates: [],
    unmanageable: [],
    nearMisses: [],
    sameNameElsewhere: [],
    disabled: false,
    ...over,
  };
}

const DESIRED = { name: "ll-test", url: URL, events: [], jql: "project in (KAN)", secret: "s3cr3t" };

type SyncOpts = {
  apply: boolean;
  onPlan?: (p: WebhookPlan, d: typeof DESIRED) => void;
  onWrite?: (w: WebhookWrite) => void;
  confirm?: (p: WebhookPlan, d: typeof DESIRED) => Promise<boolean>;
};

/**
 * Like the real executor: report the plan, ask (sync only), then each write,
 * then fail (if `fail`) or return.
 */
function returns(p: WebhookPlan, applied = false, writes: WebhookWrite[] = [], fail?: Error): void {
  runWebhookSyncMock.mockImplementation(async (_jira: unknown, opts: SyncOpts) => {
    opts.onPlan?.(p, DESIRED);
    if (opts.apply && opts.confirm && !(await opts.confirm(p, DESIRED))) {
      return { plan: p, desired: DESIRED, applied: false, declined: true };
    }
    for (const w of writes) opts.onWrite?.(w);
    if (fail) throw fail;
    return { plan: p, desired: DESIRED, applied };
  });
}

/** A terminal that answers `answer` — `sync` tests default to one that says yes. */
function terminal(answer = "y"): { isTTY: boolean; ask: Mock<(q: string) => Promise<string>> } {
  return { isTTY: true, ask: vi.fn(async (_q: string) => answer) };
}

async function cli(...argv: string[]): Promise<{ code: number; text: string }> {
  return cliWith(terminal(), ...argv);
}

async function cliWith(
  io: { isTTY: boolean; ask: (q: string) => Promise<string> },
  ...argv: string[]
): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    const code = await runJiraCli(argv, io);
    return { code, text: chunks.join("") };
  } finally {
    spy.mockRestore();
  }
}

beforeEach(() => {
  vi.stubEnv("JIRA_ADMIN_EMAIL", "");
  vi.stubEnv("JIRA_ADMIN_TOKEN", "");
  loadConfigMock.mockReturnValue({ jira: jira() });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("status — exit codes", () => {
  it("0 when in sync — the secret sync always sets isn't drift", async () => {
    returns(plan());
    const { code, text } = await cli("webhook", "status");
    expect(code).toBe(0);
    expect(text).toMatch(/ok {6}ll-test {2}\(up to date\)/);
    expect(text).not.toMatch(/secret/);
    expect(text).toMatch(/in sync\./);
  });

  it.each([
    ["needs creating", plan({ action: "create", id: undefined })],
    ["needs updating", plan({ action: "update", changed: ["jql"] })],
    ["has duplicates", plan({ duplicates: [{ id: "7", name: "ll-test" }] })],
  ])("EXIT_DRIFT (3) when it %s", async (_l, p) => {
    returns(p);
    const { code, text } = await cli("webhook", "status");
    expect(EXIT_DRIFT).toBe(3);
    expect(code).toBe(3);
    expect(text).toMatch(/drift — run `lastlight jira webhook sync`/);
  });

  it("3 for a webhook disabled in Jira — without telling them sync will fix it", async () => {
    returns(plan({ disabled: true }));
    const { code, text } = await cli("webhook", "status");
    expect(code).toBe(3);
    expect(text).toMatch(/disabled in Jira \(see note\); `sync` won't change that/);
    expect(text).not.toMatch(/run `lastlight jira webhook sync`/);
  });

  it("3 for a second webhook at our url with no id — without telling them sync will fix it", async () => {
    returns(plan({ unmanageable: [{ name: "ghost", url: "https://ll.example.com/webhooks/jira" }] }));
    const { code, text } = await cli("webhook", "status");
    expect(code).toBe(3);
    expect(text).toMatch(/has no id \(see note\): it delivers every event twice, and only Jira can remove it/);
    expect(text).not.toMatch(/run `lastlight jira webhook sync`/);
  });

  it("report-only notes alone aren't drift (they're not our webhooks)", async () => {
    returns(plan({ sameNameElsewhere: [{ name: "ll-test", url: "https://old/webhooks/jira" }] }));
    expect((await cli("webhook", "status")).code).toBe(0);
  });
});

describe("sync — exit codes", () => {
  it("0 after applying", async () => {
    returns(plan({ action: "update", changed: ["jql"] }), true);
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(0);
    expect(text).toMatch(/applied\./);
  });

  it("with nothing else differing, still sets the secret — and the plan says so", async () => {
    returns(plan(), true);
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(0);
    expect(text).toMatch(/update {2}ll-test {2}\(nothing else differs\)/);
    expect(text).toMatch(/secret → set from JIRA_WEBHOOK_SECRET \(Jira can't show the current one, so sync always sets it\)/);
    expect(text).toMatch(/applied\./);
  });

  it("a disabled webhook is still updated, and the output says sync doesn't re-enable it", async () => {
    returns(plan({ disabled: true }), true);
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(0);
    expect(text).toMatch(/applied\./);
    expect(text).toMatch(/still disabled in Jira \(see note\) — sync doesn't re-enable it/);
  });
});

describe("jiraErrorDetail — Jira's error body, made readable", () => {
  it("joins errorMessages and field errors", () => {
    const body = JSON.stringify({ errorMessages: ["Invalid JQL"], errors: { url: "must be https" } });
    expect(jiraErrorDetail(body)).toBe("Invalid JQL; url: must be https");
  });

  it("falls back to `message`", () => {
    expect(jiraErrorDetail(JSON.stringify({ message: "Bad request" }))).toBe("Bad request");
  });

  it("shows other JSON and plain text raw, whitespace collapsed", () => {
    expect(jiraErrorDetail('{"weird":\n 1}')).toBe('{"weird": 1}');
    expect(jiraErrorDetail("  Bad\n\nGateway  ")).toBe("Bad Gateway");
  });

  it("caps long bodies", () => {
    const d = jiraErrorDetail("x".repeat(2000))!;
    expect(d).toHaveLength(501);
    expect(d.endsWith("…")).toBe(true);
  });

  it("is undefined for an empty body", () => {
    expect(jiraErrorDetail("   ")).toBeUndefined();
  });
});

describe("failures print Jira's reason", () => {
  it("a 400 shows the message and what Jira said, exit 1", async () => {
    runWebhookSyncMock.mockRejectedValue(
      new JiraApiError(
        "Jira POST /rest/webhooks/1.0/webhook failed: 400",
        400,
        JSON.stringify({ errorMessages: ["The JQL query is invalid"] }),
      ),
    );
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(1);
    expect(text).toMatch(/Failed: Jira POST \/rest\/webhooks\/1\.0\/webhook failed: 400/);
    expect(text).toMatch(/Jira said: The JQL query is invalid/);
  });

  it("an empty body adds no 'Jira said' line", async () => {
    runWebhookSyncMock.mockRejectedValue(new JiraApiError("Jira PUT … failed: 500", 500, ""));
    const { text } = await cli("webhook", "sync");
    expect(text).not.toMatch(/Jira said/);
  });

  it("a non-Jira error (e.g. network) just shows its message", async () => {
    runWebhookSyncMock.mockRejectedValue(new Error("fetch failed"));
    const { code, text } = await cli("webhook", "status");
    expect(code).toBe(1);
    expect(text).toMatch(/Failed: fetch failed/);
    expect(text).not.toMatch(/Jira said/);
  });
});

describe("output — plan first, writes as they land", () => {
  it("a sync that fails part-way still shows the plan and the write that landed", async () => {
    returns(
      plan({ action: "update", changed: ["jql"], duplicates: [{ id: "7", name: "ll-old" }] }),
      false,
      [{ op: "update", name: "ll-test", id: "42" }],
      new JiraApiError("Jira DELETE /rest/webhooks/1.0/webhook/7 failed: 500", 500, ""),
    );
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(1);
    const order = [
      "update  ll-test  (changed: jql)",
      "delete  duplicate ll-old at this url (id 7)",
      "✓ updated ll-test (id 42)",
      "Failed: Jira DELETE",
    ].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).not.toMatch(/✓ deleted/);
  });

  it("each write gets a line", async () => {
    returns(plan({ action: "create", id: undefined, duplicates: [{ id: "7", name: "ll-old" }] }), true, [
      { op: "create", name: "ll-test", id: "9" },
      { op: "delete", name: "ll-old", id: "7" },
    ]);
    const { text } = await cli("webhook", "sync");
    expect(text).toMatch(/✓ created ll-test \(id 9\)\n✓ deleted duplicate ll-old \(id 7\)\n/);
  });

  it("a create with no id in the response just omits it", async () => {
    returns(plan({ action: "create", id: undefined }), true, [{ op: "create", name: "ll-test" }]);
    expect((await cli("webhook", "sync")).text).toMatch(/✓ created ll-test\n/);
  });

  it.each([
    ["status in sync", "status", () => returns(plan())],
    ["status drift", "status", () => returns(plan({ action: "update", changed: ["jql"] }))],
    ["sync applied", "sync", () => returns(plan({ action: "create", id: undefined }), true, [{ op: "create", name: "ll-test", id: "9" }])],
    ["a failure", "sync", () => returns(plan(), false, [], new Error("fetch failed"))],
    ["a failure before the plan", "sync", () => runWebhookSyncMock.mockRejectedValue(new Error("fetch failed"))],
  ])("never prints two blank lines in a row (%s)", async (_l, sub, arrange) => {
    arrange();
    const { text } = await cli("webhook", sub);
    expect(text).not.toMatch(/\n\n\n/);
    expect(text).toMatch(/\n\n/); // sections are still separated
  });
});

describe("auth failures — which status, which credential", () => {
  const ADMIN = () => {
    vi.stubEnv("JIRA_ADMIN_EMAIL", "admin@acme.com");
    vi.stubEnv("JIRA_ADMIN_TOKEN", "classic");
  };
  const reject = (status: number, body = "") =>
    runWebhookSyncMock.mockRejectedValue(new JiraApiError(`Jira GET … failed: ${status}`, status, body));

  it("401 with the admin credential ⇒ Unauthorized, check the token (incl. expiry)", async () => {
    ADMIN();
    reject(401, JSON.stringify({ message: "Client must be authenticated to access this resource." }));
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(1);
    expect(text).toMatch(/^Unauthorized \(401\)\./m);
    expect(text).toMatch(/didn't accept the admin credential.*hasn't expired/);
    expect(text).toMatch(/Jira said: Client must be authenticated/);
    expect(text).not.toMatch(/Forbidden|Failed:/);
  });

  it("403 with the admin credential ⇒ Forbidden, check the account is a Jira admin", async () => {
    ADMIN();
    reject(403);
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(1);
    expect(text).toMatch(/^Forbidden \(403\)\./m);
    expect(text).toMatch(/accepted the admin credential but refused.*Administer Jira/);
    expect(text).not.toMatch(/Unauthorized/);
  });

  it.each([
    [401, "Unauthorized"],
    [403, "Forbidden"],
  ])("%i with the runtime credential ⇒ %s, supply the admin vars", async (status, label) => {
    reject(status, JSON.stringify({ message: "scope does not match" }));
    const { code, text } = await cli("webhook", "status");
    expect(code).toBe(1);
    expect(text).toMatch(new RegExp(`^${label} \\(${status}\\)\\.`, "m"));
    expect(text).toMatch(/no admin credential was supplied.*set JIRA_ADMIN_EMAIL and JIRA_ADMIN_TOKEN/);
    expect(text).toMatch(/Jira said: scope does not match/);
  });

  it("always offers the Jira UI fallback", async () => {
    reject(401);
    expect((await cli("webhook", "sync")).text).toMatch(/register the webhook in the Jira UI/);
  });
});

describe("isDirectRun — runs as a program however it's invoked", () => {
  // Real files and a real symlink: what matters is how Node and the fs resolve them.
  // A space in the dir, so the URL form needs encoding; realpath, since macOS's
  // tmpdir is itself behind a symlink (/var → /private/var).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jira cli ")));
  const real = join(dir, "jira-cli.js");
  const link = join(dir, "lastlight-jira");
  writeFileSync(real, "");
  symlinkSync(real, link);
  const metaUrl = pathToFileURL(real).href; // what Node gives the module
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("run by its real path (even one needing URL-encoding)", () => {
    expect(metaUrl).toContain("%20");
    expect(isDirectRun(metaUrl, real)).toBe(true);
  });

  it("run through a bin symlink", () => {
    expect(isDirectRun(metaUrl, link)).toBe(true);
  });

  it("not when another program imports it", () => {
    const other = join(dir, "vitest.js");
    writeFileSync(other, "");
    expect(isDirectRun(metaUrl, other)).toBe(false);
  });

  it("not when argv[1] is missing or isn't a file", () => {
    expect(isDirectRun(metaUrl, undefined)).toBe(false);
    expect(isDirectRun(metaUrl, join(dir, "nope"))).toBe(false);
  });
});

describe("refusals before any Jira call", () => {
  it("no webhook url ⇒ explains what to set, incl. adopting a hand-made webhook; exit 2", async () => {
    loadConfigMock.mockReturnValue({ jira: jira({ webhook: { url: null, name: null } }) });
    const { code, text } = await cli("webhook", "status");
    expect(code).toBe(2);
    expect(text).toMatch(/`jira\.webhook\.url` is not set/);
    expect(text).toMatch(/jira\.webhook\.url .*\n.*jira\.webhook\.name/);
    expect(text).toMatch(/something distinctive,\n.*e\.g\. lastlight:<deployment>/);
    expect(text).toMatch(/made one by hand in Jira.*\n.*exact url and `sync` adopts it/);
    expect(runWebhookSyncMock).not.toHaveBeenCalled();
  });
});

describe("help", () => {
  // Remove with the warning when 1c mounts /webhooks/jira.
  it("warns not to sync before the /webhooks/jira endpoint exists (#501 1c)", async () => {
    const { code, text } = await cli("help");
    expect(code).toBe(0);
    expect(text).toMatch(/no \/webhooks\/jira endpoint \(it lands with #501\nphase 1c\)/);
    expect(text).toMatch(/hold off on `sync`/);
  });

  it("says the url is the identity, the name is for create only", async () => {
    const { text } = await cli("help");
    expect(text).toMatch(/one at jira\.webhook\.url \(adopted if made by hand\); no other\nis ever changed/);
    expect(text).toMatch(/name is only used when creating it/);
  });
});

describe("dispatch", () => {
  it("no arguments ⇒ usage, exit 2 (a usage error, not a request for help)", async () => {
    const { code, text } = await cli();
    expect(code).toBe(2);
    expect(text).toMatch(/^lastlight-jira — /);
  });

  it("`help` ⇒ usage, exit 0", async () => {
    const { code, text } = await cli("help");
    expect(code).toBe(0);
    expect(text).toMatch(/lastlight-jira webhook status/);
  });

  it("an unknown command ⇒ names it, shows usage, exit 2", async () => {
    const { code, text } = await cli("hooks");
    expect(code).toBe(2);
    expect(text).toMatch(/Unknown command "hooks"/);
    expect(text).toMatch(/lastlight-jira webhook sync/);
  });

  it.each([[[]], [["create"]], [["SYNC"]]])("`webhook %j` ⇒ exit 2", async (rest) => {
    const { code, text } = await cli("webhook", ...rest);
    expect(code).toBe(2);
    expect(text).toMatch(/Usage: lastlight-jira webhook sync \[--yes\] \| status/);
  });

  it("no usage error reaches config or Jira", async () => {
    for (const argv of [[], ["hooks"], ["webhook", "nope"]]) await cli(...argv);
    expect(loadConfigMock).not.toHaveBeenCalled();
    expect(runWebhookSyncMock).not.toHaveBeenCalled();
  });

  it("`status` asks for a dry run, `sync` for writes", async () => {
    returns(plan());
    await cli("webhook", "status");
    await cli("webhook", "sync");
    expect(runWebhookSyncMock.mock.calls.map((c) => c[1].apply)).toEqual([false, true]);
  });
});

describe("config guards — exit 2, no Jira call", () => {
  it.each([
    ["config fails to load", () => loadConfigMock.mockImplementation(() => { throw new Error("bad yaml at line 3"); }), /Could not load config: bad yaml at line 3/],
    ["Jira not enabled", () => loadConfigMock.mockReturnValue({ jira: undefined }), /Jira is not enabled/],
    ["no projects mapped", () => loadConfigMock.mockReturnValue({ jira: jira({ projects: {} }) }), /`jira\.projects` is empty/],
  ])("%s", async (_l, arrange, msg) => {
    arrange();
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(2);
    expect(text).toMatch(msg);
    expect(runWebhookSyncMock).not.toHaveBeenCalled();
  });
});

describe("credential choice", () => {
  // What each credential IS is webhookCreds' job (webhook-sync.test.ts); here, the env wiring.
  it("both admin vars ⇒ the admin credential reaches the executor, named without its token", async () => {
    vi.stubEnv("JIRA_ADMIN_EMAIL", "admin@acme.com");
    vi.stubEnv("JIRA_ADMIN_TOKEN", "classic-tok");
    returns(plan());
    const { text } = await cli("webhook", "status");
    expect(text).toMatch(/^using admin credential admin@acme\.com/m);
    expect(text).not.toMatch(/classic-tok/);
    expect(runWebhookSyncMock.mock.calls[0]![1].creds.source).toBe("admin");
  });

  it("neither ⇒ the runtime credential, with the caveat", async () => {
    returns(plan());
    const { text } = await cli("webhook", "status");
    expect(text).toMatch(/^using runtime credential bot@acme\.com .*only if that account is a Jira admin/m);
    expect(runWebhookSyncMock.mock.calls[0]![1].creds.source).toBe("runtime");
  });

  it("half an admin pair ⇒ exit 2 with the reason, before any Jira call", async () => {
    vi.stubEnv("JIRA_ADMIN_EMAIL", "admin@acme.com");
    const { code, text } = await cli("webhook", "sync");
    expect(code).toBe(2);
    expect(text).toMatch(/JIRA_ADMIN_EMAIL is set but JIRA_ADMIN_TOKEN isn't/);
    expect(runWebhookSyncMock).not.toHaveBeenCalled();
  });
});

describe("sync asks before writing", () => {
  const writes: WebhookWrite[] = [{ op: "update", name: "ll-test", id: "42" }];

  it.each(["y", "Y", "yes", " yes "])("%j applies", async (answer) => {
    returns(plan({ changed: ["jql"] }), true, writes);
    const io = terminal(answer);
    const { code, text } = await cliWith(io, "webhook", "sync");
    expect(io.ask).toHaveBeenCalledWith("Apply these changes? [y/N] ");
    expect(code).toBe(0);
    expect(text).toMatch(/✓ updated ll-test/);
    expect(text).toMatch(/applied\./);
  });

  it("shows the plan before asking", async () => {
    returns(plan({ changed: ["jql"] }), true, writes);
    const chunks: string[] = [];
    const io = terminal();
    io.ask.mockImplementation(async () => {
      chunks.push("<asked>");
      return "y";
    });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c) => (chunks.push(String(c)), true));
    try {
      await runJiraCli(["webhook", "sync"], io);
    } finally {
      spy.mockRestore();
    }
    const text = chunks.join("");
    expect(text.indexOf("update  ll-test")).toBeLessThan(text.indexOf("<asked>"));
    expect(text.indexOf("<asked>")).toBeLessThan(text.indexOf("✓ updated"));
  });

  it.each(["n", "no", "", "maybe"])("%j writes nothing", async (answer) => {
    returns(plan({ changed: ["jql"] }), true, writes);
    const { code, text } = await cliWith(terminal(answer), "webhook", "sync");
    expect(code).toBe(0);
    expect(text).toMatch(/Not applied — nothing written\./);
    expect(text).not.toMatch(/✓ updated|applied\./);
  });

  it("with no terminal, refuses and points at --yes — exit 2, nothing written, never asks", async () => {
    returns(plan({ changed: ["jql"] }), true, writes);
    const io = { isTTY: false, ask: vi.fn(async (_q: string) => "") };
    const { code, text } = await cliWith(io, "webhook", "sync");
    expect(code).toBe(2);
    expect(text).toMatch(/No terminal to confirm on — re-run with --yes to apply without asking\. Nothing written\./);
    expect(text).not.toMatch(/✓ updated/);
    expect(io.ask).not.toHaveBeenCalled();
  });

  it("--yes applies without asking, even with no terminal", async () => {
    returns(plan({ changed: ["jql"] }), true, writes);
    const io = { isTTY: false, ask: vi.fn(async (_q: string) => "") };
    const { code, text } = await cliWith(io, "webhook", "sync", "--yes");
    expect(code).toBe(0);
    expect(io.ask).not.toHaveBeenCalled();
    expect(text).toMatch(/✓ updated ll-test/);
  });

  it("status never asks", async () => {
    returns(plan({ changed: ["jql"] }));
    const io = terminal();
    await cliWith(io, "webhook", "status");
    expect(io.ask).not.toHaveBeenCalled();
  });

  it.each([
    ["--yes on status", ["webhook", "status", "--yes"]],
    ["an unknown flag", ["webhook", "sync", "--force"]],
    ["--yes twice", ["webhook", "sync", "--yes", "--yes"]],
  ])("%s is a usage error, before config or Jira", async (_l, argv) => {
    const { code, text } = await cli(...argv);
    expect(code).toBe(2);
    expect(text).toMatch(/Usage: lastlight-jira webhook sync \[--yes\] \| status/);
    expect(runWebhookSyncMock).not.toHaveBeenCalled();
  });
});
