import { useCallback, useEffect, useMemo, useState, lazy, Suspense } from "react";
import { api, auth, onUnauthorized, UnauthorizedError } from "./api";
import { redeemLoginCode, refreshSession, startOAuthUrl, startSessionKeeper, type RefreshDeps } from "./lib/session-auth";

/** The live dashboard's session-refresh wiring (localStorage token, real clock). */
const sessionRefreshDeps: RefreshDeps = {
  getToken: auth.getToken,
  setToken: auth.setToken,
  fetch: (input, init) => fetch(input, init),
  nowSeconds: () => Math.floor(Date.now() / 1000),
};
import { StatsHeader } from "./components/StatsHeader";
import { SessionList } from "./components/SessionList";
import { SessionFilters } from "./components/SessionFilters";
import { MessageFeed, type MessageOrder } from "./components/MessageFeed";
import { Login } from "./components/Login";
import { CliAuthorize } from "./components/CliAuthorize";
import { useSessionStream } from "./hooks/useSessionStream";
import { useIsNarrow } from "./hooks/useIsNarrow";
import { Tabs, TabButton } from "./components/Tabs";
import { WorkflowList } from "./components/WorkflowList";
import { WorkflowDefinitions } from "./components/WorkflowDefinitions";
import { HomePage } from "./components/HomePage";
import { CronsList } from "./components/CronsList";
import { LogsPage } from "./components/LogsPage";
import { ConfigPage } from "./components/ConfigPage";
import { UpdateBanner } from "./components/UpdateBanner";
import { JiraHealthBanner } from "./components/JiraHealthBanner";
// Lazy — the focused approval view embeds the MDXEditor (Lexical + CodeMirror,
// ~1 MB) in server mode, which would otherwise triple the initial bundle.
const FocusedApprovalView = lazy(() =>
  import("./components/FocusedApprovalView").then((m) => ({ default: m.FocusedApprovalView })),
);
// Lazy for the same reason — ReposPage embeds ArtifactsPage (and thus the
// MDXEditor) in its Assets sub-tab, so code-split it out of the initial bundle.
const ReposPage = lazy(() =>
  import("./components/ReposPage").then((m) => ({ default: m.ReposPage })),
);
// Lazy — pulls in React Flow (@xyflow/react); keep it out of the initial bundle.
const RouterPlayground = lazy(() =>
  import("./components/RouterPlayground").then((m) => ({ default: m.RouterPlayground })),
);
// Lazy for consistency with the other heavy tabs — the board pulls its own
// column/card tree and is not on the initial path for most sessions.
const BoardPage = lazy(() =>
  import("./components/BoardPage").then((m) => ({ default: m.BoardPage })),
);
import { FeedbackPage } from "./components/FeedbackPage";
import { ActivityPage } from "./components/ActivityPage";
// Lucide, not Heroicons: the header and toolbars were already Lucide, and the
// two libraries' stroke weights and optical sizes differ enough to read as a
// mismatch where they sit side by side.
import {
  Home,
  PlayCircle,
  Box,
  MessagesSquare,
  Clock,
  Settings,
  LayoutGrid,
  Columns3,
  Folder,
  Terminal,
  Share2,
  ThumbsUp,
  List,
} from "lucide-react";
import {
  useUrlState,
  enumParser,
  enumSerializer,
  stringParser,
  stringSerializer,
  nullableStringParser,
  nullableStringSerializer,
} from "./hooks/useUrlState";

type AuthState = "checking" | "required" | "ok";
type Tab = "home" | "board" | "sessions" | "chat-sessions" | "workflows" | "runs" | "repos" | "crons" | "feedback" | "logs" | "config" | "router-playground" | "activity";

const PAGE_SIZE = 50;

const TABS = ["home", "board", "workflows", "runs", "sessions", "chat-sessions", "repos", "crons", "feedback", "activity", "logs", "config", "router-playground"] as const;

const SESSION_SOURCE_PATHS: Record<"sessions" | "chat-sessions", string> = {
  sessions: "/admin/api/sessions",
  "chat-sessions": "/admin/api/chat-sessions",
};
const TIME_RANGES = ["hour", "day", "week", "all", "live"] as const;

/**
 * The Artifacts tab was folded into the Repos tab (its Assets sub-tab now hosts
 * the artifact viewer). Old deep links — `?tab=artifacts&repo=&key=&doc=`, still
 * live in past GitHub/Slack comments via `{{artifactUrl}}` — are rewritten in
 * place to `?tab=repos&rtab=assets&…` so they keep resolving. Runs synchronously
 * at module load, before any `useUrlState` reads the URL.
 */
function migrateLegacyArtifactsLink(): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (params.get("tab") !== "artifacts") return;
  params.set("tab", "repos");
  params.set("rtab", "assets");
  const search = params.toString();
  window.history.replaceState(
    null,
    "",
    window.location.pathname + (search ? `?${search}` : "") + window.location.hash,
  );
}
migrateLegacyArtifactsLink();

function Dashboard({ onLogout }: { onLogout: () => void }) {
  // ── Filters & navigation, all persisted to the URL ─────────────────────
  const [tab, setTab] = useUrlState<Tab>(
    "tab",
    "home",
    enumParser(TABS, "home"),
    enumSerializer<Tab>("home"),
  );
  type TimeRange = (typeof TIME_RANGES)[number];
  const [timeRange, setTimeRange] = useUrlState<TimeRange>(
    "range",
    "day",
    enumParser(TIME_RANGES, "day"),
    enumSerializer<TimeRange>("day"),
  );
  const [query, setQuery] = useUrlState<string>(
    "q",
    "",
    stringParser,
    stringSerializer,
  );
  const [sourceFilter, setSourceFilter] = useUrlState<string | null>(
    "source",
    null,
    nullableStringParser,
    nullableStringSerializer,
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [_userSelected, setUserSelected] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  const showLiveOnly = timeRange === "live";
  const [order, setOrder] = useState<MessageOrder>(
    () => (localStorage.getItem("ll-order") as MessageOrder) ?? "newest",
  );

  useEffect(() => {
    localStorage.setItem("ll-order", order);
  }, [order]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 150);
    return () => clearTimeout(t);
  }, [query]);

  // Both Sessions and Chat Sessions tabs share the same UI; only the on-disk
  // source path differs. The hook re-subscribes when sourcePath changes.
  const sessionSourcePath =
    tab === "chat-sessions" ? SESSION_SOURCE_PATHS["chat-sessions"] : SESSION_SOURCE_PATHS.sessions;
  const isChatSessionsTab = tab === "chat-sessions";
  const { sessions, status, error } = useSessionStream(limit, sessionSourcePath);

  // Selected session id is per-source — switching tabs should clear it so we
  // don't try to render a sandbox session id against the chat stream.
  useEffect(() => {
    setSelectedId(null);
    setUserSelected(false);
  }, [sessionSourcePath]);

  const availableSources = useMemo(
    () => Array.from(new Set(sessions.map((s) => s.sessionType || "agent"))).sort(),
    [sessions],
  );
  const sourceCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const s of sessions) {
      const t = s.sessionType || "agent";
      out[t] = (out[t] ?? 0) + 1;
    }
    return out;
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    let out = sessions;

    // Time range filter
    if (timeRange === "live") {
      out = out.filter((s) => s.live);
    } else if (timeRange !== "all") {
      const now = Date.now() / 1000;
      const cutoffs: Record<string, number> = { hour: 3600, day: 86400, week: 604800 };
      const cutoff = now - (cutoffs[timeRange] ?? 86400);
      out = out.filter((s) => s.started_at >= cutoff);
    }

    if (sourceFilter) out = out.filter((s) => (s.sessionType || "agent") === sourceFilter);
    if (debouncedQuery) {
      const q = debouncedQuery.toLowerCase();
      out = out.filter((s) => {
        const fields = [
          s.id,
          s.title ?? "",
          s.last_assistant_content ?? "",
          s.model ?? "",
          s.source,
        ];
        return fields.some((f) => f.toLowerCase().includes(q));
      });
    }
    return out;
  }, [sessions, sourceFilter, debouncedQuery, timeRange]);

  useEffect(() => {
    if (selectedId && !filteredSessions.some((s) => s.id === selectedId)) {
      setSelectedId(filteredSessions.length > 0 ? filteredSessions[0]!.id : null);
      setUserSelected(false);
      return;
    }
    if (!selectedId && filteredSessions.length > 0) {
      setSelectedId(filteredSessions[0]!.id);
    }
  }, [filteredSessions, selectedId]);

  // Below lg the list and the message feed are two tabs, not a split — the
  // same idiom as the Workflow Runs and Workflows pages.
  const narrow = useIsNarrow();
  const [sessionPane, setSessionPane] = useState<"list" | "messages">("list");

  const handleSelect = (id: string) => {
    setUserSelected(true);
    setSelectedId(id);
    setSessionPane("messages");
  };

  const selectedSession = useMemo(
    () => filteredSessions.find((s) => s.id === selectedId),
    [filteredSessions, selectedId],
  );

  // ── Workflow live count (for the header pill on the workflows tab) ─────
  // Polled independently of the WorkflowList's own data load so the count
  // stays accurate even when the user is on the sessions tab.
  const [workflowLiveCount, setWorkflowLiveCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await api.workflowRuns({ limit: 1, status: "active" });
        if (!cancelled) setWorkflowLiveCount(res.total);
      } catch {
        /* ignore */
      }
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const sessionLiveCount = useMemo(
    () => sessions.filter((s) => s.live).length,
    [sessions],
  );

  const [containers, setContainers] = useState<Array<{ name: string }>>([]);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const { containers: c } = await api.containers();
        if (!cancelled) setContainers(c);
      } catch {
        /* ignore */
      }
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const handleTerminate = useCallback(async () => {
    if (containers.length === 0) return;
    const target = containers[0];
    if (target) {
      await api.killContainer(target.name);
      try {
        const { containers: c } = await api.containers();
        setContainers(c);
      } catch {
        /* ignore */
      }
    }
  }, [containers]);

  // The header's "live" pill shows whichever count is relevant for the active
  // tab — workflow runs vs raw sessions.
  const headerLiveCount = tab === "sessions" ? sessionLiveCount : workflowLiveCount;

  return (
    <div className="flex flex-col h-full">
      <StatsHeader
        timeRange={timeRange}
        onTimeRangeChange={(r) => setTimeRange(r as TimeRange)}
        liveCount={headerLiveCount}
        query={query}
        onQueryChange={(q) => {
          setQuery(q);
          // Searching from the home page is meaningless — Home has no
          // searchable list. Hop the user to Workflow Runs so the query has
          // somewhere to apply.
          if (tab === "home" && q.length > 0) setTab("runs");
        }}
        streamStatus={status}
        onLogout={onLogout}
      />
      <UpdateBanner />
      <JiraHealthBanner />
      <div className="flex flex-1 overflow-hidden">
        <nav className="flex flex-col shrink-0 w-14 border-r border-hairline bg-base-200/60 py-2 gap-0.5">
          {(
            [
              { id: "home", label: "Home", Icon: Home },
              { id: "board", label: "Board", Icon: Columns3 },
              { id: "workflows", label: "Workflows", Icon: LayoutGrid },
              { id: "runs", label: "Workflow Runs", Icon: PlayCircle },
              { id: "sessions", label: "Sandbox Sessions", Icon: Box },
              { id: "chat-sessions", label: "Chat Sessions", Icon: MessagesSquare },
              { id: "repos", label: "Repos", Icon: Folder },
              { id: "crons", label: "Crons", Icon: Clock },
              { id: "feedback", label: "Feedback", Icon: ThumbsUp },
              { id: "activity", label: "Activity", Icon: List },
              { id: "logs", label: "Logs", Icon: Terminal },
              { id: "router-playground", label: "Router Playground", Icon: Share2 },
              { id: "config", label: "Config", Icon: Settings },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                onClick={() => setTab(id as Tab)}
                aria-label={label}
                title={label}
                className={`group relative flex items-center justify-center mx-1.5 h-10 rounded-panel transition-[background-color,color,box-shadow] duration-150 ${
                  active
                    ? "text-primary bg-primary/12 shadow-raise"
                    : "text-muted hover:text-strong hover:bg-base-300/40"
                }`}
              >
                {/* The active indicator is a rail on the nav's own edge rather
                    than a border on the button, so it can slide rather than
                    blink between tabs — and so the pill keeps a clean radius. */}
                {active && (
                  <span
                    aria-hidden
                    className="absolute -left-1.5 top-1.5 bottom-1.5 w-0.5 rounded-full bg-primary"
                  />
                )}
                <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.2 : 1.9} />
                <span className="pointer-events-none absolute left-full ml-2 z-20 whitespace-nowrap rounded-control border border-hairline bg-base-300 px-2 py-1 text-xs font-medium text-strong shadow-pop opacity-0 -translate-x-1 transition-all duration-100 group-hover:opacity-100 group-hover:translate-x-0">
                  {label}
                </span>
              </button>
            );
          })}
        </nav>
        <div className="flex flex-col flex-1 overflow-hidden min-w-0">
      {tab === "home" ? (
        <HomePage
          onSelectWorkflow={(id) => {
            // Pre-write `run` into the URL so WorkflowList picks it up the
            // moment it mounts after the tab switch (its useUrlState reads
            // the URL on first render).
            const url = new URL(window.location.href);
            url.searchParams.set("run", id);
            window.history.replaceState(null, "", url.toString());
            setTab("runs");
          }}
        />
      ) : tab === "board" ? (
        <Suspense fallback={<div className="p-6 text-sm text-muted">Loading…</div>}>
          <BoardPage />
        </Suspense>
      ) : tab === "sessions" || tab === "chat-sessions" ? (
        <div className="flex flex-col flex-1 overflow-hidden">
          <SessionFilters
            availableSources={availableSources}
            sourceCounts={sourceCounts}
            totalCount={sessions.length}
            sourceFilter={sourceFilter}
            onFilterChange={setSourceFilter}
          />
          {narrow && (
            <Tabs className="px-2 bg-base-200/40">
              <TabButton active={sessionPane === "list"} onClick={() => setSessionPane("list")}>
                Sessions
              </TabButton>
              <TabButton active={sessionPane === "messages"} onClick={() => setSessionPane("messages")}>
                Messages
              </TabButton>
            </Tabs>
          )}
          <div className="flex flex-1 overflow-hidden">
            {(!narrow || sessionPane === "list") && (
            <SessionList
              sessions={filteredSessions}
              error={error}
              selectedId={selectedId}
              onSelect={handleSelect}
              query={debouncedQuery}
              onLoadMore={() => setLimit((l) => l + PAGE_SIZE)}
              totalAvailable={sessions.length}
              showLiveOnly={showLiveOnly}
              className={narrow ? "flex-1 min-w-0" : undefined}
            />
            )}
            {(!narrow || sessionPane === "messages") && (
            <MessageFeed
              sessionId={selectedId}
              sourcePath={sessionSourcePath}
              order={order}
              onOrderChange={setOrder}
              searchQuery={debouncedQuery}
              isLive={selectedSession?.live}
              // Chat sessions are in-process and have no docker container to
              // terminate. Hide the kill button for that tab.
              onTerminate={isChatSessionsTab ? undefined : handleTerminate}
            />
            )}
          </div>
        </div>
      ) : tab === "crons" ? (
        <CronsList
          onOpenRuns={(workflow) => {
            // Widen the time window so an old "last run" (a weekly cron may
            // not have fired in days) is actually visible — the runs tab
            // defaults to the last day.
            setTimeRange("all");
            const url = new URL(window.location.href);
            url.searchParams.set("workflow", workflow);
            url.searchParams.set("range", "all");
            url.searchParams.delete("run");
            window.history.replaceState(null, "", url.toString());
            setTab("runs");
          }}
        />
      ) : tab === "workflows" ? (
        <WorkflowDefinitions />
      ) : tab === "router-playground" ? (
        <Suspense fallback={<div className="p-6 text-sm text-muted">Loading…</div>}>
          <RouterPlayground />
        </Suspense>
      ) : tab === "logs" ? (
        <LogsPage />
      ) : tab === "feedback" ? (
        <FeedbackPage />
      ) : tab === "activity" ? (
        <ActivityPage />
      ) : tab === "config" ? (
        <ConfigPage />
      ) : tab === "repos" ? (
        <Suspense fallback={<div className="p-6 text-sm text-muted">Loading…</div>}>
          <ReposPage timeRange={timeRange} query={debouncedQuery} />
        </Suspense>
      ) : (
        <WorkflowList
          timeRange={timeRange}
          query={debouncedQuery}
          onOpenDefinition={(name) => {
            // Switch to the Workflows browser with the named workflow
            // pre-selected. The browser reads `wf` from the URL on mount.
            const url = new URL(window.location.href);
            url.searchParams.set("wf", name);
            url.searchParams.delete("run");
            url.searchParams.delete("phase");
            window.history.replaceState(null, "", url.toString());
            setTab("workflows");
          }}
        />
      )}
        </div>
      </div>
    </div>
  );
}

// ── CLI login handoff ────────────────────────────────────────────────────────
// `lastlight login` opens this dashboard with a loopback `cli_callback` so we
// can hand a token back to the local CLI once the user authenticates. We only
// ever redirect to loopback hosts (127.0.0.1 / localhost / [::1]) so the
// dashboard can't be abused as an open token-exfiltration redirector.
const CLI_LOGIN_KEY = "cli_login";
interface CliLogin { callback: string; state: string; }

function isLoopbackCallback(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    const h = u.hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

function readCliLogin(): CliLogin | null {
  try {
    const raw = sessionStorage.getItem(CLI_LOGIN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CliLogin;
    if (parsed.callback && parsed.state && isLoopbackCallback(parsed.callback)) return parsed;
  } catch {
    /* ignore */
  }
  return null;
}

function readApprovalId(): string | null {
  return new URLSearchParams(window.location.search).get("approval");
}

export default function App() {
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [slackOAuth, setSlackOAuth] = useState(false);
  const [githubOAuth, setGithubOAuth] = useState(false);
  const [passwordLogin, setPasswordLogin] = useState(true);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [noLoginMethod, setNoLoginMethod] = useState<string | null>(null);
  const [cliLogin, setCliLogin] = useState<CliLogin | null>(() => readCliLogin());
  // Focused approval deep link (?approval=<id>). Tracked here so it survives
  // login and re-reads on pushState/popstate navigation.
  const [approvalId, setApprovalId] = useState<string | null>(() => readApprovalId());

  useEffect(() => {
    const onPop = () => setApprovalId(readApprovalId());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        // OAuth return: `?login_code=` is a one-time code, redeemed with the
        // nonce this tab stored before it left for the provider (a code from
        // anyone else's sign-in is refused). A session token is never read from
        // the URL; a stray `?token=` is only stripped.
        // If ?error= is present (set by the server on OAuth failure), capture it for
        // display on the login card and strip it from the URL.
        const params = new URLSearchParams(window.location.search);
        const loginCode = params.get("login_code");
        const strayToken = params.has("token");
        const urlError = params.get("error");
        // CLI login handoff: stash a loopback callback so it survives the
        // OAuth round-trip (which returns to /admin/?login_code=…, dropping
        // query params we don't persist). Rejected unless the callback is loopback.
        const cliCallback = params.get("cli_callback");
        const cliState = params.get("cli_state");
        let strippedCli = false;
        if (cliCallback && cliState && isLoopbackCallback(cliCallback)) {
          const entry: CliLogin = { callback: cliCallback, state: cliState };
          sessionStorage.setItem(CLI_LOGIN_KEY, JSON.stringify(entry));
          if (!cancelled) setCliLogin(entry);
          params.delete("cli_callback");
          params.delete("cli_state");
          strippedCli = true;
        }
        params.delete("login_code");
        params.delete("token");
        if (urlError && !cancelled) {
          setLoginError(urlError);
          params.delete("error");
        }
        if (loginCode || strayToken || urlError || strippedCli) {
          const newSearch = params.toString();
          const newUrl = window.location.pathname + (newSearch ? `?${newSearch}` : "") + window.location.hash;
          window.history.replaceState(null, "", newUrl);
        }
        if (loginCode) {
          const token = await redeemLoginCode(loginCode, sessionStorage, (input, init) => fetch(input, init));
          if (token) auth.setToken(token);
          else if (!cancelled) setLoginError("oauth_state");
        }

        const { required, password: passwordEnabled, slackOAuth: oauthEnabled, githubOAuth: githubOauthEnabled, mode, error: authError } = await api.authRequired();
        if (cancelled) return;
        // The server has no login method: there is nothing to sign in with, so
        // show what to configure instead of an empty login card.
        if (mode === "refuse") {
          setNoLoginMethod(authError ?? "No login method is configured on this server.");
          setAuthState("required");
          return;
        }
        if (!cancelled) setSlackOAuth(oauthEnabled);
        if (!cancelled) setGithubOAuth(githubOauthEnabled);
        if (!cancelled) setPasswordLogin(passwordEnabled);
        if (!required) {
          setAuthState("ok");
          return;
        }
        if (auth.getToken()) {
          // A session left open overnight: renew it before using it.
          const renewed = await refreshSession(sessionRefreshDeps);
          if (cancelled) return;
          if (renewed.kind === "refused") {
            endSession(renewed.method, githubOauthEnabled);
            return;
          }
          try {
            await api.health();
            if (!cancelled) setAuthState("ok");
            return;
          } catch (e) {
            if (e instanceof UnauthorizedError) {
              if (!cancelled) setAuthState("required");
              return;
            }
          }
        }
        if (!cancelled) setAuthState("required");
      } catch {
        if (!cancelled) setAuthState("required");
      }
    };
    check();
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep the session renewed in the background while signed in: every few
  // minutes and on tab focus, once under 6 h of the 12 h token remain. A
  // refused renewal (membership lost, 30-day ceiling, revoke-all) ends it.
  useEffect(() => {
    if (authState !== "ok") return;
    return startSessionKeeper({
      ...sessionRefreshDeps,
      onRefused: (method) => endSession(method, githubOAuth),
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: (handle) => window.clearInterval(handle as number),
      onFocus: (fn) => {
        const onVisible = () => {
          if (!document.hidden) fn();
        };
        window.addEventListener("focus", fn);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
          window.removeEventListener("focus", fn);
          document.removeEventListener("visibilitychange", onVisible);
        };
      },
    });
  }, [authState, githubOAuth]);

  // A refused renewal: a GitHub session goes straight back through GitHub
  // (which returns at once for an already-authorised app, so a member never
  // sees the login card); any other session drops to the login screen.
  const endSession = (method: string | undefined, githubAvailable: boolean) => {
    auth.clear();
    if (method === "github" && githubAvailable) {
      window.location.href = startOAuthUrl("github", sessionStorage);
      return;
    }
    setLoginError(null);
    setAuthState("required");
  };

  // If a token expires while the dashboard is mounted, any API call returns
  // 401; api.ts clears the token and notifies here so we drop straight to the
  // login screen instead of leaving a stale view until a manual refresh.
  useEffect(() => {
    return onUnauthorized(() => {
      setLoginError(null);
      setAuthState("required");
    });
  }, []);

  if (authState === "checking") {
    return (
      <div className="h-full flex items-center justify-center text-faint">...</div>
    );
  }
  if (authState === "required") {
    return (
      <Login
        onAuthed={() => setAuthState("ok")}
        slackOAuth={slackOAuth}
        githubOAuth={githubOAuth}
        passwordLogin={passwordLogin}
        initialErrorCode={loginError}
        noLoginMethod={noLoginMethod}
      />
    );
  }
  if (cliLogin) {
    return (
      <CliAuthorize
        callback={cliLogin.callback}
        state={cliLogin.state}
        onCancel={() => {
          sessionStorage.removeItem(CLI_LOGIN_KEY);
          setCliLogin(null);
        }}
        onAuthorized={() => {
          sessionStorage.removeItem(CLI_LOGIN_KEY);
          setCliLogin(null);
        }}
      />
    );
  }
  if (approvalId) {
    return (
      <Suspense fallback={<div className="h-full flex items-center justify-center text-faint">Loading…</div>}>
        <FocusedApprovalView
          approvalId={approvalId}
          onClose={() => {
            const url = new URL(window.location.href);
            url.searchParams.delete("approval");
            window.history.pushState(null, "", url.toString());
            setApprovalId(null);
          }}
        />
      </Suspense>
    );
  }
  return (
    <Dashboard
      onLogout={() => {
        auth.clear();
        setAuthState("required");
      }}
    />
  );
}
