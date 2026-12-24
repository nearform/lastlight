/**
 * A loopback Jira Cloud REST v3 — only the endpoints the Jira connector and the
 * Jira transport call (#501): `myself`, one ticket's fields, and its comments
 * (list newest-first, read one, create, edit, delete). Every edit is kept with
 * whether it asked Jira to email watchers (`notifyUsers`), so a test can tell
 * the checklist's silent edits from its final one. Tickets move through a
 * board's workflow (To Do → In Progress → In Review → Done, each status
 * offering the next) by transition id, and take remote links, upserted by
 * `globalId` as Jira does (plan §8). A body Jira would refuse
 * gets Jira's answer (400 INVALID_INPUT) rather than being stored: a code mark
 * beside anything but a link, which made a live run's question unpostable. The server reaches it through
 * `JIRA_SITE_URL`, the same seam a real site uses, so nothing in core knows it
 * is a fake.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { adfToMarkdown, markdownToAdf, type AdfDoc } from "#src/engine/jira/adf.js";

export interface FakeJiraTicket {
  key: string;
  summary: string;
  /** Markdown; served as ADF. */
  description?: string;
  labels?: string[];
  components?: string[];
  status?: string;
  issueType?: string;
  priority?: string;
}

export interface FakeJiraComment {
  id: string;
  authorAccountId: string;
  body: AdfDoc;
  created: string;
  parentId?: string;
  /** Each edit, in order: the body it set, and whether watchers were emailed (no `notifyUsers=false`). */
  edits: Array<{ markdown: string; notifyUsers: boolean }>;
}

/** One ticket's comments as a recorded history holds them (`FakeJira.transcript`). */
export interface JiraTicketTranscript {
  key: string;
  comments: Array<{
    /** `bot`, or the human author's account id. */
    from: string;
    markdown: string;
    /** The thread's root comment, as its index in `comments` (ids are counters, not behaviour). */
    inThread?: number;
  }>;
  /** The statuses the ticket was moved to, in order; absent when it never moved. */
  movedTo?: string[];
  /** Its remote links, as `globalId → title` (url normalised); absent when it has none. */
  links?: Record<string, string>;
}

export interface FakeJiraCall {
  method: string;
  path: string;
  /** The query string, without its `?` (`notifyUsers=false`); empty when there is none. */
  query: string;
}

export interface FakeJira {
  url: string;
  botAccountId: string;
  /** Every request, in order. */
  calls: FakeJiraCall[];
  /** A comment a person left on the ticket before the delivery that mentions it; `parentId` puts it in a thread. */
  addHumanComment: (key: string, authorAccountId: string, markdown: string, parentId?: string) => FakeJiraComment;
  /** The ticket's comments as markdown, oldest first — edits applied, deletions gone. */
  commentsOn: (key: string) => string[];
  /** The bot's comments only, as markdown. */
  botCommentsOn: (key: string) => string[];
  /** The bot's comments with the thread each is in (`parentId`, absent for top-level). */
  botRepliesOn: (key: string) => Array<{ markdown: string; parentId?: string }>;
  /** The ticket's labels as they stand, edits applied. */
  labelsOf: (key: string) => string[];
  /** The bot's comments with their ids and every edit made to each (a checklist's in-place updates). */
  botComments: (key: string) => Array<{ id: string; markdown: string; parentId?: string; edits: FakeJiraComment["edits"] }>;
  /**
   * Every ticket that has comments, by key, each comment with its author and
   * thread: what the run posted where, for a recorded history.
   */
  transcript: () => JiraTicketTranscript[];
  /** The ticket's current status. */
  statusOf: (key: string) => string;
  /** The ticket's remote links, by `globalId`. */
  remoteLinks: (key: string) => Record<string, { url: string; title: string }>;
  /** Answer every request with a 401, as Jira does for a revoked token. */
  rejectToken: (on: boolean) => void;
  /**
   * Refuse (400 INVALID_INPUT) every comment whose text contains `text`, as
   * Jira refused a gate's question once (#635); undefined stops refusing.
   */
  refuseCommentsContaining: (text: string | undefined) => void;
  close: () => Promise<void>;
}

export async function startFakeJira(opts: {
  botAccountId: string;
  tickets: FakeJiraTicket[];
}): Promise<FakeJira> {
  // Copies: an edit (a label) must not reach the scenario's own fixtures.
  const tickets = new Map(opts.tickets.map((t) => [t.key, { ...t, labels: [...(t.labels ?? [])] }]));
  const comments = new Map<string, FakeJiraComment[]>(opts.tickets.map((t) => [t.key, []]));
  const calls: FakeJiraCall[] = [];
  let nextId = 20000;
  let clock = Date.parse("2026-12-01T10:00:00.000Z");
  let rejecting = false;
  let refusing: string | undefined;
  // The board's workflow: each status offers a move to the next.
  const BOARD = ["To Do", "In Progress", "In Review", "Done"];
  const statuses = new Map(opts.tickets.map((t) => [t.key, t.status ?? "To Do"]));
  const moves = new Map<string, string[]>();
  const links = new Map<string, Map<string, { url: string; title: string }>>();
  const offered = (key: string) => {
    const next = BOARD[BOARD.indexOf(statuses.get(key)!) + 1];
    return next ? [{ id: String(11 + BOARD.indexOf(next) * 10), name: `Move to ${next}`, to: { name: next } }] : [];
  };

  const newComment = (key: string, authorAccountId: string, body: AdfDoc, parentId?: string): FakeJiraComment => {
    const c: FakeJiraComment = {
      id: String(nextId++),
      authorAccountId,
      body,
      created: new Date((clock += 1000)).toISOString(),
      ...(parentId ? { parentId } : {}),
      edits: [],
    };
    comments.get(key)!.push(c);
    return c;
  };

  const send = (res: ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) {
      res.writeHead(status);
      res.end();
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve(text ? JSON.parse(text) : undefined);
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });

  /** Why Jira would refuse this ADF body, if it would (the rules a run has hit live). */
  const invalidAdf = (node: { type?: string; marks?: Array<{ type: string }>; content?: unknown[] }): string | undefined => {
    const marks = node.marks?.map((m) => m.type) ?? [];
    if (marks.includes("code") && marks.some((m) => m !== "code" && m !== "link")) {
      return `code combined with ${marks.filter((m) => m !== "code").join(", ")}`;
    }
    for (const child of (node.content ?? []) as Array<typeof node>) {
      const why = invalidAdf(child);
      if (why) return why;
    }
    return undefined;
  };
  const refuse = (res: ServerResponse, body: AdfDoc): boolean => {
    const why =
      invalidAdf(body as Parameters<typeof invalidAdf>[0]) ??
      (refusing && adfToMarkdown(body).includes(refusing) ? `refused by the scenario: contains ${JSON.stringify(refusing)}` : undefined);
    if (!why) return false;
    send(res, 400, { errorMessages: ["INVALID_INPUT"], errors: { comment: "INVALID_INPUT" }, fake: why });
    return true;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    calls.push({ method, path, query: url.search.replace(/^\?/, "") });
    if (rejecting) return send(res, 401, { errorMessages: ["Unauthorized"] });

    if (method === "GET" && path === "/rest/api/3/myself") {
      return send(res, 200, { accountId: opts.botAccountId, displayName: "Last Light", accountType: "app" });
    }

    const sub = /^\/rest\/api\/3\/issue\/([^/]+)\/(transitions|remotelink)$/.exec(path);
    if (sub) {
      const key = tickets.get(sub[1]!)?.key;
      if (!key) return send(res, 404, { errorMessages: ["Issue does not exist"] });
      if (sub[2] === "transitions" && method === "GET") return send(res, 200, { transitions: offered(key) });
      if (sub[2] === "transitions" && method === "POST") {
        const id = ((await readBody(req)) as { transition?: { id?: string } }).transition?.id;
        const move = offered(key).find((o) => o.id === id);
        if (!move) return send(res, 400, { errorMessages: [`Transition id '${id}' is not valid for this issue.`] });
        statuses.set(key, move.to.name);
        moves.set(key, [...(moves.get(key) ?? []), move.to.name]);
        return send(res, 204);
      }
      if (sub[2] === "remotelink" && method === "POST") {
        const { globalId, object } = (await readBody(req)) as { globalId: string; object: { url: string; title: string } };
        const mine = links.get(key) ?? new Map();
        const created = !mine.has(globalId);
        mine.set(globalId, { url: object.url, title: object.title });
        links.set(key, mine);
        return send(res, created ? 201 : 200, { id: mine.size, self: `remotelink/${mine.size}` });
      }
      return send(res, 405, { errorMessages: [`${method} ${path} not faked`] });
    }

    const m = /^\/rest\/api\/3\/issue\/([^/]+)(\/comment(?:\/([^/]+))?)?$/.exec(path);
    const ticket = m ? tickets.get(m[1]!) : undefined;
    if (!m || !ticket) return send(res, 404, { errorMessages: ["Issue does not exist"] });
    const key = ticket.key;
    const list = comments.get(key)!;

    if (!m[2] && method === "GET") {
      return send(res, 200, {
        key,
        fields: {
          summary: ticket.summary,
          description: ticket.description ? markdownToAdf(ticket.description) : null,
          labels: ticket.labels ?? [],
          components: (ticket.components ?? []).map((name) => ({ name })),
          status: { name: statuses.get(key)! },
          ...(ticket.issueType ? { issuetype: { name: ticket.issueType } } : {}),
          ...(ticket.priority ? { priority: { name: ticket.priority } } : {}),
        },
      });
    }
    // A ticket edit: only the label operations triage makes (#501 phase 4).
    if (!m[2] && method === "PUT") {
      const { update } = (await readBody(req)) as { update?: { labels?: Array<{ add?: string; remove?: string }> } };
      const labels = new Set(ticket.labels ?? []);
      for (const op of update?.labels ?? []) {
        if (op.add) labels.add(op.add);
        if (op.remove) labels.delete(op.remove);
      }
      ticket.labels = [...labels];
      return send(res, 204);
    }
    if (m[2] && !m[3] && method === "GET") {
      // The client asks for `orderBy=-created&maxResults=n`.
      const max = Number(url.searchParams.get("maxResults") ?? "50");
      const newestFirst = [...list].reverse().slice(0, max);
      return send(res, 200, {
        comments: newestFirst.map((c) => ({
          id: c.id,
          author: { accountId: c.authorAccountId },
          body: c.body,
          created: c.created,
          ...(c.parentId ? { parentId: Number(c.parentId) } : {}),
        })),
      });
    }
    if (m[2] && !m[3] && method === "POST") {
      // `parentId` (undocumented on create) makes it a reply in that thread, as on a live site.
      const { body, parentId } = (await readBody(req)) as { body: AdfDoc; parentId?: number };
      if (refuse(res, body)) return;
      const c = newComment(key, opts.botAccountId, body, parentId !== undefined ? String(parentId) : undefined);
      return send(res, 201, { id: c.id });
    }
    const target = m[3] ? list.find((c) => c.id === m[3]) : undefined;
    if (m[3] && !target) return send(res, 404, { errorMessages: ["Comment not found"] });
    if (target && method === "GET") {
      return send(res, 200, {
        id: target.id,
        author: { accountId: target.authorAccountId },
        body: target.body,
        created: target.created,
        ...(target.parentId ? { parentId: Number(target.parentId) } : {}),
      });
    }
    if (target && method === "PUT") {
      const { body } = (await readBody(req)) as { body: AdfDoc };
      if (refuse(res, body)) return;
      target.body = body;
      target.edits.push({ markdown: adfToMarkdown(target.body), notifyUsers: url.searchParams.get("notifyUsers") !== "false" });
      return send(res, 200, { id: target.id });
    }
    if (target && method === "DELETE") {
      list.splice(list.indexOf(target), 1);
      return send(res, 204);
    }
    return send(res, 405, { errorMessages: [`${method} ${path} not faked`] });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => send(res, 500, { errorMessages: [(err as Error).message] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;

  const asMarkdown = (key: string, onlyBot: boolean) =>
    (comments.get(key) ?? [])
      .filter((c) => !onlyBot || c.authorAccountId === opts.botAccountId)
      .map((c) => adfToMarkdown(c.body));

  return {
    url: `http://127.0.0.1:${port}`,
    botAccountId: opts.botAccountId,
    calls,
    addHumanComment: (key, author, markdown, parentId) => newComment(key, author, markdownToAdf(markdown), parentId),
    commentsOn: (key) => asMarkdown(key, false),
    botCommentsOn: (key) => asMarkdown(key, true),
    labelsOf: (key) => [...(tickets.get(key)?.labels ?? [])],
    botRepliesOn: (key) =>
      (comments.get(key) ?? [])
        .filter((c) => c.authorAccountId === opts.botAccountId)
        .map((c) => ({ markdown: adfToMarkdown(c.body), ...(c.parentId ? { parentId: c.parentId } : {}) })),
    botComments: (key) =>
      (comments.get(key) ?? [])
        .filter((c) => c.authorAccountId === opts.botAccountId)
        .map((c) => ({ id: c.id, markdown: adfToMarkdown(c.body), ...(c.parentId ? { parentId: c.parentId } : {}), edits: c.edits })),
    transcript: () => {
      // Run ids and this fake's port change every run; a history records neither.
      const norm = (text: string) =>
        text
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
          .replaceAll(`127.0.0.1:${port}`, "<jira>");
      return [...comments.entries()]
        .filter(([key, list]) => list.length > 0 || moves.has(key) || links.has(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, list]) => ({
          key,
          ...(moves.has(key) ? { movedTo: moves.get(key) } : {}),
          ...(links.has(key)
            ? { links: Object.fromEntries([...links.get(key)!].map(([id, l]) => [norm(id), norm(l.title)])) }
            : {}),
          comments: list.map((c) => {
            const root = c.parentId ? list.findIndex((p) => p.id === c.parentId) : -1;
            return {
              from: c.authorAccountId === opts.botAccountId ? "bot" : c.authorAccountId,
              markdown: norm(adfToMarkdown(c.body)),
              ...(root >= 0 ? { inThread: root } : {}),
            };
          }),
        }));
    },
    statusOf: (key) => statuses.get(key) ?? "",
    remoteLinks: (key) => Object.fromEntries(links.get(key) ?? []),
    refuseCommentsContaining: (text) => {
      refusing = text;
    },
    rejectToken: (on) => {
      rejecting = on;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
