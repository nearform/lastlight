/**
 * Pure webhook reconcile for `lastlight jira webhook sync|status` (#501 §2):
 * the desired webhook from config, diffed against Jira's list into a plan. No
 * IO (the `pr-decisions.ts` role); the executor is `webhook-sync.ts`.
 */
import { WEBHOOK_JQL_FILTER_KEY, type JiraWebhook, type JiraWebhookSpec } from "./client.js";

/** The events a Last Light Jira webhook subscribes to. */
export const WEBHOOK_EVENTS = [
  "jira:issue_created",
  "jira:issue_updated",
  "comment_created",
] as const;

/** A webhook we only report on — never modify or delete. */
export interface ReportedWebhook {
  name: string;
  url: string;
}

export interface WebhookPlan {
  /**
   * What `sync` does to our webhook (the one at the configured url). An existing
   * one is always updated: the secret can't be compared, so `sync` always sets it.
   */
  action: "create" | "update";
  /** Our webhook's id (see `webhookId`). */
  id?: string;
  /** Our webhook's current name — an update sends this, so a UI rename stays. */
  name?: string;
  /**
   * Which fields can be seen to differ (update only): `"events"`, `"jql"`, `"url"`,
   * `"body"`, or `"secret"` when the webhook has none at all. Empty ⇒ only the
   * secret is (re)set — not drift.
   */
  changed: string[];
  /** Extra webhooks at our url — unambiguously ours, deleted on sync. */
  duplicates: Array<{ id: string; name: string }>;
  /** At our url but with no id to address them by — reported. */
  unmanageable: ReportedWebhook[];
  /** Our endpoint under a different scheme (e.g. `http://`) — reported, not adopted. */
  nearMisses: ReportedWebhook[];
  /** The configured name at another url — maybe our old endpoint, maybe another tool's. Reported, never touched. */
  sameNameElsewhere: ReportedWebhook[];
  /**
   * Our webhook is disabled in Jira, so nothing is delivered. Report-only —
   * disabling is deliberate and config can't express "paused" — but drift for
   * `status`.
   */
  disabled: boolean;
}

/**
 * The desired webhook, from config. `name` is only used on create; the JQL
 * scopes deliveries to the mapped projects. Jira never returns the secret (only
 * `isSigned`), so `sync` always sets it rather than compare it.
 */
export function desiredWebhook(args: {
  name: string;
  url: string;
  projects: Record<string, unknown>;
  secret?: string;
}): JiraWebhookSpec {
  // Sorted, so reordering the overlay's projects isn't drift. Quoted, because a
  // key can be a JQL reserved word (GO, SET, ADD…) that Jira rejects bare.
  const keys = Object.keys(args.projects)
    .sort()
    .map((k) => `"${k.replace(/["\\]/g, "\\$&")}"`);
  return {
    name: args.name,
    url: args.url,
    events: [...WEBHOOK_EVENTS],
    jql: `project in (${keys.join(", ")})`,
    secret: args.secret,
  };
}

/**
 * Canonical url for comparison: scheme + host lowercased, default port and
 * trailing slashes dropped, query kept, fragment dropped. http and https stay
 * distinct. An unparseable url comes back trimmed, so it only equals itself.
 */
export function normaliseUrl(raw: string): string {
  const trimmed = raw.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}${u.search}`;
}

/** The normalised url without its scheme — spots an http/https near-miss to report. */
export function endpointKey(raw: string): string {
  return normaliseUrl(raw).replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
}

/**
 * A webhook's id: the listed numeric `id`, else the last segment of `self` (all
 * a create response has), else undefined.
 */
export function webhookId(w: Pick<JiraWebhook, "id" | "self">): string | undefined {
  if (typeof w.id === "number" || (typeof w.id === "string" && w.id)) return String(w.id);
  if (!w.self) return undefined;
  const seg = w.self.replace(/\/+$/, "").split("/").pop();
  return seg || undefined;
}

function canonicalUrl(raw: string): string {
  try {
    return new URL(raw.trim()).href;
  } catch {
    return raw.trim();
  }
}

function sameEvents(a: string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((e) => sb.has(e));
}

/** Fields that differ between an existing webhook and the desired one. Name is NOT compared. */
function drift(w: JiraWebhook, desired: JiraWebhookSpec): string[] {
  const changed: string[] = [];
  if (!sameEvents(w.events ?? [], desired.events)) changed.push("events");
  if ((w.filters?.[WEBHOOK_JQL_FILTER_KEY] ?? undefined) !== (desired.jql ?? undefined)) changed.push("jql");
  // Normalisation decides whose webhook it is, not whether it's right: the
  // server routes strictly, so `…/jira/` 404s where `…/jira` doesn't. Compared
  // in URL's canonical form — host case, default port and IDN punycode don't
  // affect delivery, and Jira may store them canonicalised — path kept exact.
  if (canonicalUrl(w.url) !== canonicalUrl(desired.url)) changed.push("url");
  // "Exclude body" (a UI checkbox) would deliver empty requests.
  if (w.excludeBody === true) changed.push("body");
  // An unsigned webhook (e.g. adopted from the UI) would fail the connector's
  // HMAC check on every delivery; an update sets the secret. Absent ⇒ signed.
  if (desired.secret && w.isSigned === false) changed.push("secret");
  return changed;
}

/**
 * Diff the desired webhook against Jira's. Identity is the url: a webhook at
 * the configured (normalised) url is ours whatever it's called, so a hand-made
 * one is adopted; nothing at any other url is modified or deleted. Several at
 * our url are all ours — keep one, delete the rest. Near-misses and same-named
 * webhooks elsewhere are reported.
 */
export function reconcileWebhooks(desired: JiraWebhookSpec, existing: JiraWebhook[]): WebhookPlan {
  const ourUrl = normaliseUrl(desired.url);
  const ourEndpoint = endpointKey(desired.url);

  const atOurUrl: JiraWebhook[] = [];
  const nearMisses: ReportedWebhook[] = [];
  const sameNameElsewhere: ReportedWebhook[] = [];
  for (const w of existing) {
    if (normaliseUrl(w.url) === ourUrl) {
      atOurUrl.push(w);
    } else if (endpointKey(w.url) === ourEndpoint) {
      nearMisses.push({ name: w.name, url: w.url });
    } else if (w.name === desired.name) {
      sameNameElsewhere.push({ name: w.name, url: w.url });
    }
  }

  // Without an `id` or `self` we can neither update nor delete it.
  const manageable = atOurUrl.filter((w) => webhookId(w));
  const unmanageable = atOurUrl
    .filter((w) => !webhookId(w))
    .map((w) => ({ name: w.name, url: w.url }));
  const reports = { unmanageable, nearMisses, sameNameElsewhere };

  if (atOurUrl.length === 0) {
    return { action: "create", changed: [], duplicates: [], ...reports, disabled: false };
  }

  // Which to keep (the rest are deleted): enabled + matching, else enabled,
  // else matching, else first. Enabled outranks matching so a working webhook
  // is never deleted in favour of a disabled one. None manageable ⇒ the first
  // (its update has no id, so `sync` refuses).
  const pool = manageable.length > 0 ? manageable : atOurUrl;
  const isEnabled = (w: JiraWebhook) => w.enabled !== false; // absent ⇒ assume enabled
  const matches = (w: JiraWebhook) => drift(w, desired).length === 0;
  const keep =
    pool.find((w) => isEnabled(w) && matches(w)) ??
    pool.find(isEnabled) ??
    pool.find(matches) ??
    pool[0];
  const duplicates = manageable
    .filter((w) => w !== keep)
    .map((w) => ({ id: webhookId(w)!, name: w.name }));

  const changed = drift(keep, desired);
  return {
    action: "update",
    id: webhookId(keep),
    name: keep.name,
    changed,
    duplicates,
    ...reports,
    disabled: !isEnabled(keep),
  };
}

/**
 * Whether Jira can be seen not to match config — `status`'s exit code. Includes
 * two things `sync` can't fix: a webhook disabled in Jira (it delivers nothing),
 * and one at our url that Jira lists without an id (it delivers every event a
 * second time, and can only be removed in Jira). Setting the secret isn't
 * drift: `sync` always does it. The other report-only notes (near-misses, same
 * name elsewhere) aren't drift either: they're about webhooks at other urls.
 */
export function hasDrift(plan: WebhookPlan): boolean {
  return (
    plan.action === "create" ||
    plan.changed.length > 0 ||
    plan.duplicates.length > 0 ||
    plan.disabled ||
    plan.unmanageable.length > 0
  );
}

/**
 * Human-readable plan lines for the CLI. `status` shows what can be seen to
 * differ; `sync` shows what it will write, which always includes the secret.
 */
export function renderPlan(plan: WebhookPlan, desired: JiraWebhookSpec, mode: "status" | "sync"): string[] {
  const lines: string[] = [];
  if (plan.action === "create") {
    lines.push(`create  ${desired.name}`);
    lines.push(`        url    ${desired.url}`);
    lines.push(`        events ${desired.events.join(", ")}`);
    lines.push(`        jql    ${desired.jql ?? "(none)"}`);
    if (desired.secret) lines.push("        secret from JIRA_WEBHOOK_SECRET");
  } else if (plan.changed.length === 0 && (mode === "status" || !desired.secret)) {
    lines.push(`ok      ${plan.name ?? desired.name}  (up to date)`);
  } else {
    const what = plan.changed.length > 0 ? `changed: ${plan.changed.join(", ")}` : "nothing else differs";
    lines.push(`update  ${plan.name ?? desired.name}  (${what})`);
    if (plan.changed.includes("events")) lines.push(`        events → ${desired.events.join(", ")}`);
    if (plan.changed.includes("jql")) lines.push(`        jql    → ${desired.jql ?? "(none)"}`);
    if (plan.changed.includes("url")) lines.push(`        url    → ${desired.url}`);
    if (plan.changed.includes("body")) lines.push("        body   → included (it was excluded, so deliveries were empty)");
    if (plan.changed.includes("secret")) {
      lines.push("        secret → set from JIRA_WEBHOOK_SECRET (it had none, so deliveries were unsigned)");
    } else if (mode === "sync" && desired.secret) {
      lines.push("        secret → set from JIRA_WEBHOOK_SECRET (Jira can't show the current one, so sync always sets it)");
    }
  }
  if (plan.disabled) {
    lines.push(
      `note    "${plan.name ?? desired.name}" is DISABLED in Jira — no events are being delivered. ` +
        "Re-enable it in Jira (Settings → System → WebHooks) if that isn't intentional; sync won't re-enable it.",
    );
  }
  for (const d of plan.duplicates) {
    lines.push(`delete  duplicate ${d.name} at this url (id ${d.id})`);
  }
  for (const w of plan.unmanageable) {
    lines.push(`note    "${w.name}" is at this url but Jira gave no id for it — can't update or delete it; check it in Jira`);
  }
  for (const w of plan.nearMisses) {
    lines.push(`note    "${w.name}" points at ${w.url} — same endpoint, different scheme; not adopted. Delete it in Jira if it's stale`);
  }
  for (const w of plan.sameNameElsewhere) {
    lines.push(
      `note    "${w.name}" at ${w.url} has the configured name but another url (left untouched) — ` +
        "if it's this deployment's old endpoint, delete it in Jira; if it belongs to another tool, ignore this",
    );
  }
  return lines;
}
