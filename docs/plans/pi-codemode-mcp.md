# pi configuration from the overlay: codemode, MCP (with OAuth) and custom tools

Status: in progress, one PR (`feat/pi-codemode-mcp`), stacked on #601.

## Why

pi 1.10 can give an agent **codemode**, **MCP servers** and **custom tools**.
codemode means the model writes a JavaScript script, run in QuickJS, that
calls the other tools. Custom tools are pi extensions written in TypeScript.
agentic-pi runs pi through its SDK, and the SDK loads none of these on its own.
An operator must be able to configure all of it from the overlay, in
`config.yaml` or as files in `instance/pi/`:
- codemode is off by default;
- MCP supports static secrets and OAuth;
- scope is per workflow.

Already done on this branch:
- #601: the checkout's `.pi/` is untrusted unless the operator sets
  `pi.trustProject`, and each turn gets a fresh pi agent dir;
- pi bumped to 1.10.0.

## Decisions

1. **The operator supplies all pi config.** A repo's `.lastlight/` `pi` key is
   refused, even when allow-listed (#601). An overlay's `pi/` is never a repo
   asset layer.
2. **MCP servers reach pi only through `pi.registerMcpServer()`**, from
   agentic-pi's own inline extension. The MCP extension's `loadConfig` returns
   no servers, so no `mcp.json` on disk is read.
3. **Secrets never sit in config.** Values are `${VAR}` references to
   `instance/secrets/.env`. They reach a turn through the per-turn credential
   channel (on containers the first stdin line, `--stdin-secrets` — never env,
   which `/proc/<pid>/environ` exposes to the model's shell; a typed run option
   in-process) and
   are registered with the redactor. `!command` interpolation is refused at
   boot.
4. **The harness owns OAuth.** Login, the token store and refresh all live
   host-side. A turn receives only a current access token, as a bearer header.
   A refresh token never enters a sandbox.
5. **Scope:** operator-wide defaults plus `pi.workflows.<name>` overrides. MCP
   hosts join the egress allowlist globally at boot, since docker's strict
   firewall is generated at boot.

## Contract between the parts

### agentic-pi (`packages/agentic-pi`)

New run option (`run()`) and CLI input:

```ts
/** What the harness tells pi beyond the model and prompt. All optional. */
export interface PiRunConfig {
  /** pi settings, applied with SettingsManager.applyOverrides AFTER the retry block. */
  settings?: Record<string, unknown>;
  codemode?: { enabled: boolean; mode?: "on" | "only"; inlineBudget?: number; models?: boolean };
  toolSearch?: boolean;
  /**
   * pi's own McpServerConfig shape (stdio: command/args/env/cwd; http:
   * url/headers; common: enabled/timeout/protocol/description/exposure/
   * toolExposure). Values in `env` and `headers` may hold `${VAR}`, resolved
   * from the turn's env map (below), never from process.env on the in-process
   * path. No `oauth` / `auth` keys: the harness turns an OAuth server into
   * `headers: { Authorization: "Bearer ${LASTLIGHT_MCP_TOKEN_<NAME>}" }`
   * before it gets here.
   */
  mcpServers?: Record<string, Record<string, unknown>>;
  /** Absolute paths of extension files/dirs to load (the harness staged them). */
  extensionPaths?: string[];
}
```

- `RunOptions.piConfig?: PiRunConfig`, plus `RunOptions.piEnv?: Record<string, string>`.
  `piEnv` is the map `${VAR}` resolves from, so the in-process backends never
  touch `process.env`.
- **CLI (containers):**
  - `AGENTIC_PI_PI_CONFIG` env var (JSON PiRunConfig), plus `--pi-config <json>`
    (the flag wins).
  - `--extension <path>`, repeatable, appended to `extensionPaths`.
  - On the CLI path, `${VAR}` resolves from the `--stdin-secrets` frame
    (`{"env":{…}}`, the first stdin line, before the prompt).
- **Validation:** a bad PiRunConfig is a hard error, as `--providers` is. A
  `${VAR}` that isn't set marks that server failed; it does not fail the run.
  `!command` values are refused.
- **Wiring in `runner.ts`:**
  - `createCodemodeExtension` and `createToolSearchExtension` are added when
    enabled and activated with `applyOverrides({ defaultTools: ["+codemode"] })`.
  - `createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }), createTransport, logPath })`
    plus an inline factory that registers each server.
  - A custom transport resolves `${VAR}` from the turn's map.
  - `await session.bindExtensions({ uiContext })` runs before `prompt()`, and
    `session_shutdown` is emitted before `dispose()`.
  - Errors in nested codemode tool calls (`parentToolCallId`) don't count
    toward `toolErrors`, `lastToolErrored` or `sawError`.
  - Stdio servers are refused on `--sandbox gondolin`, because they would run
    on the host.
- **Events:** one record each, after the session header:
  - `{ type: "extension_status", extension: "mcp", status: "configured" | "skipped", servers: [{ name, state: "connected" | "failed" | "connecting", tools: number, error?: string }] }`
  - `{ type: "extension_status", extension: "codemode", status, … }`
  Both are emitted only when configured, so existing fixtures don't change.
  `RunResult.mcp` and `RunResult.codemode` carry the same data.

### Core config (`packages/shared/src/pi-config.ts`, `apps/server`)

```yaml
pi:
  trustProject: false                              # #601
  codemode: { enabled: false, mode: on, inlineBudget: 0, models: true }
  toolSearch: false
  settings: {}                                     # any pi setting, passed through
  mcp:
    servers:
      <name>:                                      # [A-Za-z0-9_-]+
        # stdio
        command: docs-mcp
        args: [--stdio]
        env: { DOCS_KEY: "${DOCS_KEY}" }
        # or http
        url: https://mcp.example.com/mcp
        headers: { Authorization: "Bearer ${EXAMPLE_TOKEN}" }
        oauth: { clientId?, clientSecret?: "${VAR}", scope?, authServerMetadataUrl?, clientName? }   # http only
        # common
        description: …
        exposure: codemode | deferred | direct | hidden
        toolExposure: { "<pattern>": <exposure> }
        timeout: 60
        enabled: true
  extensions: [my-tools]                           # instance/pi/extensions/<name>.ts or <name>/index.ts
  workflows:
    <workflow>:                                    # must be a catalog workflow
      codemode: { enabled: true }                  # deep-merged over the global block
      toolSearch: true
      settings: {}
      mcp: { servers: [sentry, docs] }             # a SUBSET of server names; [] = none
      extensions: [my-tools]                       # a subset of names
```

- **Files:**
  - `instance/pi/settings.json` is the base for `pi.settings`.
  - `instance/pi/mcp.json` (`{ "mcpServers": {…} }`) is the base for
    `pi.mcp.servers`.
  - `config.yaml` is laid over both: settings deep-merge, servers merge by
    name with `config.yaml` winning.
- **Refused at load** (`Invalid config: pi.…`, exit 78, so `server update`'s
  pre-check fails too):
  - unknown keys;
  - `!command`;
  - `type: sse`;
  - `oauth` on a stdio server;
  - both `oauth` and an `Authorization` header;
  - an extension name with no file;
  - a `workflows.<name>` that isn't in the catalog, or a server or extension
    name that isn't defined;
  - stdio servers on `gondolin` / `none`;
  - extensions on `kubernetes` (until the skill-bundle tar carries them).
- **Resolution per workflow** (pure, in shared):
  `resolvePiForWorkflow(pi, workflowName) → { run: PiRunConfig (no secrets, extension NAMES), envVars: string[], oauthServers: string[], hosts: string[] }`.
  MCP servers are opt-in: a workflow gets only the servers its `mcp.servers`
  lists (changed after v0.54.0 — the first cut defaulted to every server).
  `extensions` replaces the global set; the other keys deep-merge.
- **Frozen at dispatch**, like `sandboxProfile`, as the harness-owned var
  `piConfig` (added to `HARNESS_OWNED_VARS`, so `/api/run` can't set it).
- **Per turn, in the orchestrator:**
  1. Each `${VAR}` in `envVars` gets its value from `process.env`, which is
     `registerSecret`ed.
  2. Each OAuth server gets a token from the hook
     `mcpAccessToken(server, cfg)`, delivered as `LASTLIGHT_MCP_TOKEN_<NAME>`
     (name upper-cased, `-` → `_`). No token means the server is left out of
     the turn and a warning goes on the run.
  3. Values go in the stdin frame (containers, `RunAgentOpts.piSecrets`) or
     the in-process option `piEnv`.
  4. `piConfig` JSON goes in `sandboxEnv.AGENTIC_PI_PI_CONFIG` (containers) or
     `RunAgentOpts.piConfig` (in-process).
  5. Extensions are copied into `.lastlight-pi/<step>/` on docker/smol and
     passed as `--extension` paths; the in-process backends get the overlay's
     own paths (pi loads them in the harness process, so never a copy in the
     checkout).
- **The OAuth hook seam:** core exposes `setMcpTokenProvider(fn)` (default:
  none, so OAuth servers are skipped with a warning). The OAuth module
  installs it at boot.
- **Egress:** the hosts of HTTP servers (not their OAuth endpoints, which only
  the harness reaches), validated with `parseOperatorAllowHosts`, are added
  through `setPiMcpHosts()` and appended in `defaultAllowlist()` — on the
  container backends only; on gondolin/none the MCP client is in the harness.
- **Redaction:** `redactPublic` masks every `env` / `headers` / `oauth.clientSecret`
  value under `pi.mcp`.

### MCP OAuth (`apps/server/src/engine/mcp-oauth.ts` and friends)

- **Store:** `$STATE_DIR/mcp-auth.json`, mode 0600, keyed `"<name>|<url>"`, each
  entry pi-mcp's `McpOAuthState` (`clientInformation`, `tokens`,
  `tokensExpireAt`, `discovery`). It reuses the atomic-write pattern of
  `packages/shared/src/oauth.ts`.
- **Login** uses the public `@earendil-works/pi-mcp/oauth` subpath
  (`startMcpSignIn` / `completeMcpSignIn`), with core's own client metadata
  and `clientName: "Last Light"`.
- **Routes:**
  - `GET /admin/api/mcp`: each server's sign-in state, expiry and last error.
  - `POST /admin/api/mcp/:server/login` returns `{ authorizationUrl }`. The
    redirect is `<public url>/oauth/mcp/callback`.
  - `POST /admin/api/mcp/:server/login/complete` takes `{ redirectUrl }`, the
    CLI's paste path for loopback-only servers.
  - `DELETE /admin/api/mcp/:server/login` removes the tokens.
  - `GET /oauth/mcp/callback` (public, state-checked) completes the sign-in.
  - Each action writes `activity_log`.
- **`mcpAccessToken(server, cfg, { minValiditySeconds })`** refreshes under a
  per-server lock when the token expires within `minValiditySeconds` (the
  step's timeout plus a margin, capped at half the token's lifetime so a
  short-lived token isn't refreshed every turn), persists, `registerSecret`s the access token
  (ephemeral), and returns it.
- **CLI:** `lastlight mcp list | login <server> [--paste] | logout <server>`,
  as a thin admin-API client.
- **Dashboard:** a Connections pane under Config, with state, expiry and a
  Connect / Reconnect button.

**Built** (`feat/pi-mcp-oauth`), as above, with these decisions:

- **Public URL:** the existing `PUBLIC_URL` (else `https://$DOMAIN`) is the
  redirect base; with neither set, the admin request's own origin (`Host`,
  `X-Forwarded-Proto` honoured). No new config key.
- **Paste path:** `POST …/login` with `{ paste: true }` uses the loopback
  redirect `http://127.0.0.1/callback`; `login/complete` takes the URL the
  browser landed on.
- **`login` answers `{ signedIn: true }`** when `startMcpSignIn` refreshed a
  stored grant (no browser step), else `{ signedIn: false, authorizationUrl,
  redirectUrl }`.
- **Refresh** uses `refreshAuthorization` with the stored discovery and client
  (pi-mcp's `refreshStoredTokens` is not exported). `invalid_grant` clears the
  dead tokens. Errors carry the OAuth error code only.
- **`authMiddleware`** let every path ending `/login` through unauthenticated;
  it now matches the password-login route exactly, so `/admin/api/mcp/:server/login`
  is admin-only.
- **Loopback MCP URLs** are accepted and join no egress allowlist (other IP
  literals still refused).

## Verification

- `pnpm check` and `pnpm --filter lastlight-core test:e2e`.
- agentic-pi tests with fake stdio and HTTP MCP servers, codemode on and off,
  an extension, the nested-error case, and per-turn env resolution.
- An e2e scenario with a fake MCP server and a fake OAuth server: login
  through the admin API, a turn whose call reaches the server with the bearer
  token, refresh, and per-workflow scoping.
- Before release, a paired pr-review eval arm for the pi 1.8 → 1.10 bump.
- A manual docker check: a real stdio server in a sandbox profile, a
  header-token server and one OAuth server.

## Later (not in this PR)

- An MCP proxy that keeps credentials outside the sandbox, like the model
  gateway.
- Extensions on kubernetes.
- Refreshing a token mid-turn.
