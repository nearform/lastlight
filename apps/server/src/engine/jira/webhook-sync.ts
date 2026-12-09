/**
 * Executor for `lastlight jira webhook sync|status` (#501 §2): list Jira's
 * webhooks, reconcile (`webhook-reconcile.ts`), and on `apply` create / update /
 * delete to match.
 *
 * Webhook management needs a Jira-admin account ("Administer Jira", which
 * scopes don't override), so it uses the operator-supplied admin credential —
 * not the least-privilege runtime token, which only works if it's itself admin.
 */
import { JiraClient, type JiraClientDeps, type JiraCreds, type JiraWebhookSpec } from "./client.js";
import type { JiraConfig } from "../../config/config.js";
import { desiredWebhook, reconcileWebhooks, webhookId, type WebhookPlan } from "./webhook-reconcile.js";

/**
 * How long `sync` waits out 429s. The client's 10s default can't absorb even
 * one of Jira's 60s no-`Retry-After` backoffs, and an operator command would
 * rather wait than fail.
 */
export const WEBHOOK_SYNC_MAX_RETRY_WAIT_MS = 120_000;

/** The credential `sync` will use, and where it came from. */
export interface WebhookCreds {
  creds: JiraCreds;
  source: "admin" | "runtime";
  /** One line for the operator — never includes the token. */
  describe: string;
}

/** A misconfigured credential (e.g. half an admin pair) — a usage error, not a Jira failure. */
export class WebhookCredsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookCredsError";
  }
}

/**
 * Pick the credential for webhook management (env values passed in):
 * - both `JIRA_ADMIN_EMAIL` + `JIRA_ADMIN_TOKEN` ⇒ admin, on the site url (no cloudId);
 * - neither ⇒ the runtime credential, unchanged;
 * - exactly one ⇒ refuse, rather than fall back and blame the missing admin vars.
 * Blank counts as unset.
 */
export function webhookCreds(
  jira: JiraConfig,
  admin: { email?: string; token?: string },
): WebhookCreds {
  const email = admin.email?.trim() || undefined;
  const token = admin.token?.trim() || undefined;
  if (email && token) {
    return {
      creds: { siteUrl: jira.siteUrl, email, apiToken: token },
      source: "admin",
      describe: `admin credential ${email} → ${jira.siteUrl}`,
    };
  }
  if (email || token) {
    const missing = email ? "JIRA_ADMIN_TOKEN" : "JIRA_ADMIN_EMAIL";
    const present = email ? "JIRA_ADMIN_EMAIL" : "JIRA_ADMIN_TOKEN";
    throw new WebhookCredsError(
      `${present} is set but ${missing} isn't — set both to use an admin credential, or neither to use the runtime one`,
    );
  }
  const target = jira.cloudId ? `the Jira API gateway (cloudId ${jira.cloudId})` : jira.siteUrl;
  return {
    creds: { siteUrl: jira.siteUrl, cloudId: jira.cloudId, email: jira.email, apiToken: jira.apiToken },
    source: "runtime",
    describe: `runtime credential ${jira.email} → ${target} (works only if that account is a Jira admin)`,
  };
}

export interface WebhookSyncResult {
  plan: WebhookPlan;
  desired: JiraWebhookSpec;
  applied: boolean;
  /** `confirm` said no, so nothing was written. */
  declined?: boolean;
}

/** One write `sync` made, reported as it lands. */
export interface WebhookWrite {
  op: "create" | "update" | "delete";
  name: string;
  /** The webhook's id — for a create, from the `self` Jira returned (may be absent). */
  id?: string;
}

export async function runWebhookSync(
  jira: JiraConfig,
  opts: {
    apply: boolean;
    /** From `webhookCreds()`; defaults to the runtime credential. */
    creds?: WebhookCreds;
    /** Called with the plan BEFORE any write, so it's shown even if a write fails. */
    onPlan?: (plan: WebhookPlan, desired: JiraWebhookSpec) => void;
    /** Called after each write succeeds, so a mid-way failure shows what landed. */
    onWrite?: (write: WebhookWrite) => void;
    /** Asked after the plan, before any write; false ⇒ nothing is written. Absent ⇒ apply. */
    confirm?: (plan: WebhookPlan, desired: JiraWebhookSpec) => Promise<boolean>;
  },
  deps: {
    /** A ready client (tests). Skips credential selection entirely. */
    client?: JiraClient;
    /** Passed to the client we build — tests inject `fetch` / `sleep` here. */
    clientDeps?: Omit<JiraClientDeps, "maxRetryWaitMs">;
  } = {},
): Promise<WebhookSyncResult> {
  const client =
    deps.client ??
    new JiraClient((opts.creds ?? webhookCreds(jira, {})).creds, {
      ...deps.clientDeps,
      maxRetryWaitMs: WEBHOOK_SYNC_MAX_RETRY_WAIT_MS,
    });

  const desired = desiredWebhook({
    // Config load requires a name with a url, and the CLI refuses without a url.
    name: jira.webhook.name ?? "",
    url: jira.webhook.url ?? "",
    projects: jira.projects,
    secret: jira.webhookSecret,
  });

  const existing = await client.listWebhooks();
  const plan = reconcileWebhooks(desired, existing);
  opts.onPlan?.(plan, desired);

  let applied = false;
  if (opts.apply) {
    // Refuse before any write: an existing webhook is always updated (at least
    // to set the secret), and one with no id can't be addressed.
    if (plan.action === "update" && !plan.id) {
      const what = plan.changed.length > 0 ? ` (${plan.changed.join(", ")})` : " to set the secret";
      throw new Error(
        `the webhook at ${desired.url} needs an update${what} but Jira ` +
          "returned no id for it, so it can't be changed — fix or delete it in Jira, then re-run",
      );
    }
    if (opts.confirm && !(await opts.confirm(plan, desired))) {
      return { plan, desired, applied: false, declined: true };
    }
    if (plan.action === "create") {
      const created = await client.createWebhook(desired);
      applied = true;
      opts.onWrite?.({ op: "create", name: desired.name, id: webhookId(created ?? {}) });
    } else if (plan.action === "update" && plan.id) {
      // Keep the current name, so a UI rename isn't undone.
      const name = plan.name ?? desired.name;
      await client.updateWebhook(plan.id, { ...desired, name });
      applied = true;
      opts.onWrite?.({ op: "update", name, id: plan.id });
    }
    for (const dup of plan.duplicates) {
      await client.deleteWebhook(dup.id);
      applied = true;
      opts.onWrite?.({ op: "delete", name: dup.name, id: dup.id });
    }
  }

  return { plan, desired, applied };
}
