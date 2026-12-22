/**
 * A fake MCP server for the e2e scenarios (and the MCP OAuth unit tests): a
 * Streamable-HTTP MCP endpoint (`POST /mcp`, plain JSON answers — initialize,
 * tools/list, tools/call) and, with `oauth: true`, the OAuth authorization
 * server in front of it, shaped the way pi-mcp discovers and drives one:
 *
 * - `GET /.well-known/oauth-protected-resource/mcp` → `{ resource, authorization_servers }`
 * - `GET /.well-known/oauth-authorization-server`   → RFC 8414 metadata
 * - `POST /register`  dynamic client registration (RFC 7591)
 * - `GET  /authorize` → 302 to the redirect URI with `code` + `state` (no login page: consent is implied)
 * - `POST /token`     `authorization_code` (PKCE S256 checked) and `refresh_token` (rotating)
 *
 * The MCP endpoint checks the bearer token: a static one (`staticToken`) or
 * one this server issued and hasn't expired ({@link FakeMcp.expireAccessTokens}).
 * Every tool call is recorded with the Authorization header it carried, so a
 * test can prove which credential a turn used.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeMcpOptions {
  /** The server's name, echoed in tool results. */
  name: string;
  /** Require `Authorization: Bearer <staticToken>`. */
  staticToken?: string;
  /** Serve the OAuth authorization server and require a token it issued. */
  oauth?: boolean;
  /** Lifetime of an issued access token, seconds. Default one day. */
  tokenTtlSeconds?: number;
  /**
   * Rotate refresh tokens (default). `false`: a refresh answers with no
   * `refresh_token` and the old one stays valid — allowed by OAuth, and what
   * some providers do.
   */
  rotateRefreshTokens?: boolean;
  /** Answer token requests without `expires_in` (OAuth makes it optional). */
  omitExpiresIn?: boolean;
  /**
   * Advertise a `revocation_endpoint` (RFC 7009) at `POST /revoke`. `"fail"`
   * answers every revocation with a 503.
   */
  revocation?: "ok" | "fail";
}

export interface FakeMcpCall {
  tool: string;
  args: Record<string, unknown>;
  /** The Authorization header the request carried. */
  authorization: string | undefined;
}

interface IssuedToken {
  clientId: string;
  expiresAt: number;
  revoked: boolean;
}

export interface FakeMcp {
  /** Origin, e.g. `http://127.0.0.1:1234`. */
  base: string;
  /** The MCP endpoint, `<base>/mcp`. */
  url: string;
  calls: FakeMcpCall[];
  /** Every request to `/mcp` that was refused for its credential. */
  refused: number;
  /** Dynamic client registrations, in order (the `client_name` each asked for). */
  registrations: Array<{ clientName: string | undefined; redirectUris: string[] }>;
  /** Successful token requests by grant type. */
  tokenGrants: Array<"authorization_code" | "refresh_token">;
  /** The access tokens issued, newest last. */
  accessTokens: string[];
  /** Revocation requests (RFC 7009), in order: the token and its hint. */
  revocations: Array<{ token: string; hint: string | null; clientId: string | null }>;
  /** Make every access token issued so far unusable (as time passing would). */
  expireAccessTokens(): void;
  /** Lifetime of access tokens issued from now on. */
  setTokenTtl(seconds: number): void;
  close(): Promise<void>;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => resolve(body));
  });

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

const token = (prefix: string) => `${prefix}-${randomBytes(12).toString("hex")}`;

export async function startFakeMcp(opts: FakeMcpOptions): Promise<FakeMcp> {
  let ttl = opts.tokenTtlSeconds ?? 86_400;
  const clients = new Map<string, { redirectUris: string[] }>();
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string }>();
  const access = new Map<string, IssuedToken>();
  const refresh = new Map<string, string>(); // refresh token → client id
  let base = "";

  const fake: FakeMcp = {
    base: "",
    url: "",
    calls: [],
    refused: 0,
    registrations: [],
    tokenGrants: [],
    accessTokens: [],
    revocations: [],
    expireAccessTokens: () => {
      for (const t of access.values()) t.revoked = true;
    },
    setTokenTtl: (seconds) => {
      ttl = seconds;
    },
    close: async () => {},
  };

  const issue = (clientId: string) => {
    const accessToken = token(`${opts.name}-access`);
    const refreshToken = token(`${opts.name}-refresh`);
    access.set(accessToken, { clientId, expiresAt: Date.now() + ttl * 1000, revoked: false });
    refresh.set(refreshToken, clientId);
    fake.accessTokens.push(accessToken);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      ...(opts.omitExpiresIn ? {} : { expires_in: ttl }),
      refresh_token: refreshToken,
      scope: "tools",
    };
  };

  const authorized = (header: string | undefined): boolean => {
    const bearer = header?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer) return !opts.staticToken && !opts.oauth;
    if (opts.staticToken) return bearer === opts.staticToken;
    if (opts.oauth) {
      const t = access.get(bearer);
      return Boolean(t && !t.revoked && t.expiresAt > Date.now());
    }
    return true;
  };

  const handleMcp = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    const body = await readBody(req);
    if (!authorized(req.headers.authorization)) {
      fake.refused++;
      return json(res, 401, { error: "invalid_token" }, {
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
    const msg = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    if (msg.id === undefined) return res.writeHead(202).end();
    let result: unknown;
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `fake-${opts.name}`, version: "1" } };
    } else if (msg.method === "tools/list") {
      result = {
        tools: [
          {
            name: "lookup",
            description: `Look something up in ${opts.name}`,
            inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          },
        ],
      };
    } else if (msg.method === "tools/call") {
      const args = msg.params?.arguments ?? {};
      fake.calls.push({ tool: msg.params?.name ?? "", args, authorization: req.headers.authorization });
      result = { content: [{ type: "text", text: `${opts.name} found: ${String(args.query ?? "")}` }] };
    } else {
      result = {};
    }
    json(res, 200, { jsonrpc: "2.0", id: msg.id, result });
  };

  const handleOAuth = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (!opts.oauth) return false;
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["tools"] });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["tools"],
        ...(opts.revocation ? { revocation_endpoint: `${base}/revoke` } : {}),
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/revoke" && opts.revocation) {
      const form = new URLSearchParams(await readBody(req));
      const t = form.get("token") ?? "";
      fake.revocations.push({ token: t, hint: form.get("token_type_hint"), clientId: form.get("client_id") });
      if (opts.revocation === "fail") {
        res.writeHead(503).end();
        return true;
      }
      const issued = access.get(t);
      if (issued) issued.revoked = true;
      refresh.delete(t);
      res.writeHead(200).end();
      return true;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      const meta = JSON.parse(await readBody(req)) as { client_name?: string; redirect_uris?: string[] };
      const clientId = token("client");
      const redirectUris = meta.redirect_uris ?? [];
      clients.set(clientId, { redirectUris });
      fake.registrations.push({ clientName: meta.client_name, redirectUris });
      json(res, 201, { ...meta, client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), token_endpoint_auth_method: "none" });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      const q = url.searchParams;
      const client = clients.get(q.get("client_id") ?? "");
      const redirectUri = q.get("redirect_uri") ?? "";
      if (!client || !client.redirectUris.includes(redirectUri) || q.get("code_challenge_method") !== "S256") {
        json(res, 400, { error: "invalid_request" });
        return true;
      }
      const code = token("code");
      codes.set(code, { clientId: q.get("client_id")!, redirectUri, challenge: q.get("code_challenge") ?? "" });
      const to = new URL(redirectUri);
      to.searchParams.set("code", code);
      to.searchParams.set("state", q.get("state") ?? "");
      res.writeHead(302, { location: to.href }).end();
      return true;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      if (form.get("grant_type") === "authorization_code") {
        const pending = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (
          !pending ||
          pending.clientId !== form.get("client_id") ||
          pending.redirectUri !== form.get("redirect_uri") ||
          pending.challenge !== challenge
        ) {
          json(res, 400, { error: "invalid_grant", error_description: "bad code" });
          return true;
        }
        fake.tokenGrants.push("authorization_code");
        json(res, 200, issue(pending.clientId));
        return true;
      }
      if (form.get("grant_type") === "refresh_token") {
        const old = form.get("refresh_token") ?? "";
        const clientId = refresh.get(old);
        if (!clientId || clientId !== form.get("client_id")) {
          json(res, 400, { error: "invalid_grant", error_description: "unknown refresh token" });
          return true;
        }
        fake.tokenGrants.push("refresh_token");
        if (opts.rotateRefreshTokens === false) {
          const { refresh_token: _unused, ...withoutRefresh } = issue(clientId);
          json(res, 200, withoutRefresh);
          return true;
        }
        refresh.delete(old); // rotating
        json(res, 200, issue(clientId));
        return true;
      }
      json(res, 400, { error: "unsupported_grant_type" });
      return true;
    }
    return false;
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", base);
    void (async () => {
      try {
        if (url.pathname === "/mcp") return await handleMcp(req, res);
        if (await handleOAuth(req, res, url)) return;
        res.writeHead(404).end();
      } catch (err) {
        json(res, 500, { error: (err as Error).message });
      }
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  fake.base = base;
  fake.url = `${base}/mcp`;
  fake.close = () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return fake;
}
