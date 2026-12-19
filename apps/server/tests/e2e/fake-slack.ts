/**
 * In-process fake Slack, the Slack half of the e2e harness (#435 Phase 2,
 * slice 10), as `FakeGitHub` is the GitHub half.
 *
 * **Outbound** (the bot's Web API calls): the connector's `WebClient` is
 * pointed here through `startServer`'s `testing.slackApiUrl` seam. Only the
 * methods the connector calls are served — `auth.test`, `users.info`,
 * `chat.postMessage`, `chat.update`, `reactions.add` and
 * `assistant.threads.setStatus` — with Slack's response shapes and real-looking
 * `ts` values. Anything else answers `{ ok: false, error: "unknown_method" }`
 * (an HTTP 200, so `WebClient` throws at once instead of retrying) and is
 * recorded in {@link FakeSlack.unknownCalls}, which the harness's history
 * capture refuses to record past: a gap fails the test rather than passing
 * silently.
 *
 * **Inbound** (a human in Slack): {@link FakeSlack.userMessage} records the
 * human's message in the same store and returns the Events API `event` for it;
 * the harness signs and POSTs it to the real `/webhooks/slack`.
 * {@link FakeSlack.clickPayload} builds the interactivity payload for a button
 * on a message the bot posted, for `/webhooks/slack/interactions`.
 *
 * {@link FakeSlack.transcript} is the store normalised for a twin history:
 * threads in order of first appearance, each message's author, final text,
 * whether it was edited, reactions and the Block Kit action ids, with `ts`s, run ids and
 * dashboard links replaced by stable tokens.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const SLACK_TEAM = "T0E2E";
export const SLACK_BOT_USER = "U0BOT";
export const SLACK_CHANNEL = "C0E2E";

export interface SlackMessage {
  channel: string;
  ts: string;
  /** Thread root; absent on a top-level message. */
  threadTs?: string;
  /** `bot`, or the human's user id. */
  user: string;
  text: string;
  blocks?: unknown[];
  /** Every earlier `{ text, blocks }`, oldest first: one per `chat.update`. */
  edits: { text: string; blocks?: unknown[] }[];
  reactions: string[];
}

/** A `chat.postEphemeral`: visible only to `user`, never stored as a thread message. */
export interface SlackEphemeral {
  channel: string;
  threadTs?: string;
  user: string;
  text: string;
}

export interface SlackApiCall {
  method: string;
  args: Record<string, unknown>;
}

/** One thread of {@link FakeSlack.transcript}. */
export interface SlackThreadTranscript {
  thread: string;
  messages: {
    from: string;
    text: string;
    /**
     * Whether `chat.update` ever touched it. Not the count: how often a
     * checklist re-renders is timing and engine bookkeeping (a YAML resume
     * re-walks its steps), not behaviour, the reason the GitHub trace drops
     * comment edits. {@link FakeSlack.messages} keeps every edit.
     */
    edited: boolean;
    reactions?: string[];
    /** The `action_id`s of the message's `actions` blocks (approval buttons). */
    actions?: string[];
  }[];
  /** Ephemeral notices posted into the thread (`chat.postEphemeral`): recipient and text. */
  ephemeral?: { to: string; text: string }[];
  /**
   * The thread's recorded conversation (`messaging_messages`, what a later
   * chat turn rehydrates), when the caller resolves it: role and text.
   */
  conversation?: string[];
}

export interface FakeSlack {
  url: string;
  /** The `slackApiUrl` to hand `WebClient` (`<url>/api/`). */
  apiUrl: string;
  calls: SlackApiCall[];
  unknownCalls: SlackApiCall[];
  /** Every message, in post order. */
  messages: SlackMessage[];
  /** Every `chat.postEphemeral`, in post order (not part of {@link messages}). */
  ephemerals: SlackEphemeral[];
  /** A thread's messages (its root first), in post order. */
  thread: (channel: string, threadTs: string) => SlackMessage[];
  /**
   * A human posts `text`: recorded in the store, and returned as the Events
   * API `event`. `mention: true` makes it an `app_mention` (with the bot's
   * `<@U…>` in the text), else a channel `message` (a thread reply when
   * `threadTs` is set).
   */
  userMessage: (m: { user: string; text: string; threadTs?: string; mention?: boolean; channel?: string }) => {
    event: Record<string, unknown>;
    ts: string;
  };
  /** The `block_actions` payload for a click on button `actionId` of the bot's message `ts`. */
  clickPayload: (m: { channel?: string; ts: string; actionId: string; user: string }) => Record<string, unknown>;
  /**
   * The store, normalised. `conversation` resolves a thread's recorded
   * conversation (role + text per message) by its channel and root `ts`.
   */
  transcript: (
    conversation?: (channel: string, threadTs: string) => Promise<{ role: string; content: string }[] | undefined>,
  ) => Promise<SlackThreadTranscript[]>;
  close: () => Promise<void>;
}

export interface FakeSlackOptions {
  /** User id → handle served by `users.info` (default: the id, lower-cased). */
  users?: Record<string, string>;
}

export async function startFakeSlack(opts: FakeSlackOptions = {}): Promise<FakeSlack> {
  const calls: SlackApiCall[] = [];
  const unknownCalls: SlackApiCall[] = [];
  const messages: SlackMessage[] = [];
  const ephemerals: SlackEphemeral[] = [];
  // Slack `ts`s are `<epoch seconds>.<6 digits>`, unique per channel.
  let seq = 0;
  const nextTs = () => `1765700000.${String(++seq * 100).padStart(6, "0")}`;
  const find = (channel: string, ts: string) => messages.find((m) => m.channel === channel && m.ts === ts);

  const handle = (method: string, args: Record<string, unknown>): Record<string, unknown> => {
    switch (method) {
      case "auth.test":
        return { ok: true, url: "https://e2e.slack.com/", team: "e2e", user: "last-light", team_id: SLACK_TEAM, user_id: SLACK_BOT_USER, bot_id: "B0BOT" };
      case "users.info": {
        const id = String(args.user ?? "");
        const name = opts.users?.[id] ?? id.toLowerCase();
        return { ok: true, user: { id, team_id: SLACK_TEAM, name, real_name: name, profile: { real_name: name, display_name: name } } };
      }
      case "chat.postMessage": {
        const channel = String(args.channel ?? "");
        const ts = nextTs();
        const threadTs = typeof args.thread_ts === "string" && args.thread_ts ? args.thread_ts : undefined;
        const msg: SlackMessage = {
          channel,
          ts,
          ...(threadTs ? { threadTs } : {}),
          user: "bot",
          text: String(args.text ?? ""),
          ...(Array.isArray(args.blocks) ? { blocks: args.blocks } : {}),
          edits: [],
          reactions: [],
        };
        messages.push(msg);
        return { ok: true, channel, ts, message: { type: "message", user: SLACK_BOT_USER, text: msg.text, ts, ...(threadTs ? { thread_ts: threadTs } : {}) } };
      }
      case "chat.postEphemeral": {
        const channel = String(args.channel ?? "");
        const user = String(args.user ?? "");
        if (!channel || !user) return { ok: false, error: "invalid_arguments" };
        const threadTs = typeof args.thread_ts === "string" && args.thread_ts ? args.thread_ts : undefined;
        ephemerals.push({ channel, ...(threadTs ? { threadTs } : {}), user, text: String(args.text ?? "") });
        return { ok: true, message_ts: nextTs() };
      }
      case "chat.update": {
        const channel = String(args.channel ?? "");
        const ts = String(args.ts ?? "");
        const msg = find(channel, ts);
        if (!msg) return { ok: false, error: "message_not_found" };
        msg.edits.push({ text: msg.text, ...(msg.blocks ? { blocks: msg.blocks } : {}) });
        msg.text = String(args.text ?? "");
        if (Array.isArray(args.blocks) && args.blocks.length > 0) msg.blocks = args.blocks;
        else delete msg.blocks;
        return { ok: true, channel, ts, text: msg.text };
      }
      case "reactions.add": {
        const msg = find(String(args.channel ?? ""), String(args.timestamp ?? ""));
        if (!msg) return { ok: false, error: "message_not_found" };
        const name = String(args.name ?? "");
        if (msg.reactions.includes(name)) return { ok: false, error: "already_reacted" };
        msg.reactions.push(name);
        return { ok: true };
      }
      case "assistant.threads.setStatus":
        return { ok: true };
      default:
        unknownCalls.push({ method, args });
        return { ok: false, error: "unknown_method" };
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const method = (req.url ?? "").replace(/^\/api\//, "").replace(/\?.*$/, "");
      const raw = Buffer.concat(chunks).toString("utf8");
      const args: Record<string, unknown> = {};
      if ((req.headers["content-type"] ?? "").includes("application/json")) {
        Object.assign(args, raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } else {
        // `WebClient` form-encodes, JSON-stringifying every non-scalar (blocks).
        for (const [k, v] of new URLSearchParams(raw)) {
          args[k] = /^[[{]/.test(v) ? safeJson(v) : v;
        }
      }
      calls.push({ method, args });
      const out = handle(method, args);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;

  const thread = (channel: string, threadTs: string) =>
    messages.filter((m) => m.channel === channel && (m.ts === threadTs || m.threadTs === threadTs));

  const transcript: FakeSlack["transcript"] = async (conversation) => {
    const roots: string[] = [];
    for (const m of messages) {
      const root = `${m.channel}:${m.threadTs ?? m.ts}`;
      if (!roots.includes(root)) roots.push(root);
    }
    const tsToken = new Map<string, string>();
    for (const m of messages) tsToken.set(m.ts, `<ts${tsToken.size + 1}>`);
    const norm = (text: string) =>
      text
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
        // A run's branch / issue dir (`lastlight/explore-<8 hex of the run id>`).
        .replace(/\b([a-z][a-z-]*)-[0-9a-f]{8}\b/g, "$1-<run>")
        .replace(/\d{10}\.\d{6}/g, (ts) => tsToken.get(ts) ?? "<ts>");
    const out: SlackThreadTranscript[] = [];
    for (const [i, root] of roots.entries()) {
      const [channel, rootTs] = root.split(":") as [string, string];
      const conv = conversation ? await conversation(channel, rootTs) : undefined;
      const eph = ephemerals.filter((e) => e.channel === channel && e.threadTs === rootTs);
      out.push({
      thread: `thread ${i + 1}`,
      messages: messages
        .filter((m) => `${m.channel}:${m.threadTs ?? m.ts}` === root)
        .map((m) => {
          const actions = (m.blocks ?? [])
            .filter((b): b is { type: string; elements?: { action_id?: string }[] } => (b as { type?: string })?.type === "actions")
            .flatMap((b) => (b.elements ?? []).map((e) => e.action_id ?? ""));
          return {
            from: m.user === "bot" ? "bot" : `user:${opts.users?.[m.user] ?? m.user.toLowerCase()}`,
            text: norm(m.text),
            edited: m.edits.length > 0,
            ...(m.reactions.length ? { reactions: [...m.reactions] } : {}),
            ...(actions.length ? { actions } : {}),
          };
        }),
      ...(eph.length ? { ephemeral: eph.map((e) => ({ to: `user:${opts.users?.[e.user] ?? e.user.toLowerCase()}`, text: norm(e.text) })) } : {}),
      ...(conv ? { conversation: conv.map((m) => `${m.role}: ${norm(m.content)}`) } : {}),
      });
    }
    return out;
  };

  return {
    url,
    apiUrl: `${url}/api/`,
    calls,
    unknownCalls,
    messages,
    ephemerals,
    thread,
    userMessage: ({ user, text, threadTs, mention, channel = SLACK_CHANNEL }) => {
      const ts = nextTs();
      const body = mention ? `<@${SLACK_BOT_USER}> ${text}` : text;
      messages.push({ channel, ts, ...(threadTs ? { threadTs } : {}), user, text: body, edits: [], reactions: [] });
      const event: Record<string, unknown> = {
        type: mention ? "app_mention" : "message",
        user,
        text: body,
        ts,
        channel,
        team: SLACK_TEAM,
        event_ts: ts,
        ...(mention ? {} : { channel_type: "channel" }),
        ...(threadTs ? { thread_ts: threadTs } : {}),
      };
      return { event, ts };
    },
    clickPayload: ({ channel = SLACK_CHANNEL, ts, actionId, user }) => {
      const msg = find(channel, ts);
      if (!msg) throw new Error(`FakeSlack: no message ${channel}/${ts} to click on`);
      const button = (msg.blocks ?? [])
        .filter((b) => (b as { type?: string }).type === "actions")
        .flatMap((b) => ((b as { elements?: Record<string, unknown>[] }).elements ?? []))
        .find((e) => e.action_id === actionId);
      if (!button) throw new Error(`FakeSlack: message ${ts} has no button ${actionId}`);
      return {
        type: "block_actions",
        team: { id: SLACK_TEAM },
        user: { id: user },
        channel: { id: channel },
        trigger_id: `trigger-${ts}-${actionId}`,
        message: { ts, ...(msg.threadTs ? { thread_ts: msg.threadTs } : {}), text: msg.text, blocks: msg.blocks ?? [] },
        actions: [{ type: "button", action_id: actionId, value: button.value, action_ts: ts }],
      };
    },
    transcript,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function safeJson(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}
