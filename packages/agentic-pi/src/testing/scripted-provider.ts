/**
 * TEST-ONLY scripted model provider.
 *
 * Replays a script of assistant turns through pi-ai's own provider seam
 * (`createProvider` → `ModelRegistry.registerProvider(provider)`, the same path
 * pi's `fauxProvider` uses), so a test drives a REAL agentic-pi session — real
 * tool loop, real read/write/edit/bash, real `github_*` tools against a fake
 * GitHub — without a paid model.
 *
 * Selection is by model spec: `scripted/<key>`. The runner only reaches this
 * module (via a dynamic import) when the provider prefix is `scripted`, so a
 * production run never loads it.
 *
 * Why not pi's `fauxProvider` directly: it overwrites every response's `usage`
 * with a character-count estimate, and the scripts here need exact token
 * numbers so cost/token accounting downstream can be asserted.
 *
 * Scripts live on `globalThis` (keyed by a `Symbol.for`), not module state, so
 * a test that imports `agentic-pi/testing` and a runner that loaded this file
 * through a different specifier (src vs dist, a bundler alias) still share one
 * registry.
 */

import { readFileSync } from "node:fs";
import {
  calculateCost,
  createAssistantMessageEventStream,
  createProvider,
} from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  JsonObject,
  Message,
  Model,
  Provider,
  SimpleStreamOptions,
  StopReason,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  TranscriptContext,
} from "@earendil-works/pi-ai";

/** Provider prefix that selects this module: model spec `scripted/<key>`. */
export const SCRIPTED_PROVIDER_ID = "scripted";

/** Env var naming a JSON script file, for the CLI / subprocess case. */
export const SCRIPT_FILE_ENV = "AGENTIC_PI_SCRIPT_FILE";

const SCRIPTED_API = "scripted";

export interface ScriptedToolCall {
  name: string;
  args: JsonObject;
  /** Tool-call id. Default: `<key>-t<turn>-c<index>` (deterministic). */
  id?: string;
}

export interface ScriptedUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** What a turn's `expect` callback sees: the conversation up to this call. */
export interface ScriptedTurnContext {
  key: string;
  /** 0-based index of the turn about to be replayed. */
  turn: number;
  /** Every message the model was sent (system, user, assistant, toolResult). */
  messages: Message[];
  /** Tool results since the previous assistant turn — what the last tool calls returned. */
  toolResults: ToolResultMessage[];
  /** Text of the first user message (the run's prompt). */
  prompt: string;
}

export interface ScriptedTurn {
  text?: string;
  thinking?: string;
  toolCalls?: ScriptedToolCall[];
  /** Default: `"toolUse"` when there are tool calls, else `"stop"`. */
  stopReason?: Extract<StopReason, "stop" | "length" | "toolUse" | "error">;
  /** Required when `stopReason` is `"error"`. */
  errorMessage?: string;
  /** Token usage reported for this turn. Default: all zero. */
  usage?: ScriptedUsage;
  /**
   * Assert on the conversation before this turn is replayed (e.g. on the
   * previous tool results). A throw fails the turn loudly. In-process only —
   * a JSON script file cannot carry it.
   */
  expect?: (ctx: ScriptedTurnContext) => void;
}

export interface ScriptedSession {
  /**
   * Bind this session to a run only when its prompt contains this substring /
   * matches this RegExp. Unset = binds to the next new run on this key.
   */
  match?: string | RegExp;
  turns: ScriptedTurn[];
}

export interface RegisterScriptOptions {
  /** Same `match` as {@link ScriptedSession.match}. */
  match?: string | RegExp;
  /** Per-million-token rates the reported cost is computed from. Default: zero. */
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

/** A turn the provider could not serve: an exhausted script, an unbound run, a failed `expect`. */
export interface ScriptedFailure {
  key: string;
  turn: number;
  message: string;
}

/** Observation of every model call on one key, for assertions after the run. */
export interface ScriptHandle {
  key: string;
  /** One entry per model call, in order. */
  readonly calls: ScriptedTurnContext[];
  readonly failures: ScriptedFailure[];
  /** Throws if any session still has unreplayed turns, or any turn failed. */
  assertConsumed(): void;
}

interface SessionState {
  session: ScriptedSession;
  /** Pi session id this script session is bound to; undefined until first call. */
  boundTo?: string;
  cursor: number;
}

interface KeyState {
  sessions: SessionState[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  handle: ScriptHandle & { calls: ScriptedTurnContext[]; failures: ScriptedFailure[] };
}

const STORE_SYMBOL = Symbol.for("agentic-pi.scripted-provider.store");

function store(): Map<string, KeyState> {
  const g = globalThis as unknown as Record<symbol, Map<string, KeyState> | undefined>;
  let s = g[STORE_SYMBOL];
  if (!s) {
    s = new Map();
    g[STORE_SYMBOL] = s;
  }
  return s;
}

function newKeyState(key: string): KeyState {
  const state: KeyState = {
    sessions: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    handle: {
      key,
      calls: [],
      failures: [],
      assertConsumed() {
        const problems: string[] = state.handle.failures.map((f) => f.message);
        state.sessions.forEach((s, i) => {
          if (s.cursor < s.session.turns.length) {
            problems.push(
              `scripted/${key} session ${i} replayed ${s.cursor} of ${s.session.turns.length} turns`,
            );
          }
        });
        if (problems.length > 0) throw new Error(problems.join("\n"));
      },
    },
  };
  return state;
}

/**
 * Register a script session for `scripted/<key>`. Calling again on the same key
 * appends another session — the next run on that key (or the next whose prompt
 * matches) replays it — so one workflow can run the same phase twice. Use
 * {@link clearScripts} between tests.
 */
export function registerScript(
  key: string,
  turns: ScriptedTurn[] | ScriptedSession,
  options: RegisterScriptOptions = {},
): ScriptHandle {
  // options.match applies to both forms; a session's own match wins over it.
  const session: ScriptedSession = Array.isArray(turns)
    ? { turns, match: options.match }
    : { ...turns, match: turns.match ?? options.match };
  let state = store().get(key);
  if (!state) {
    state = newKeyState(key);
    store().set(key, state);
  }
  if (options.cost) {
    state.cost = {
      input: options.cost.input,
      output: options.cost.output,
      cacheRead: options.cost.cacheRead ?? 0,
      cacheWrite: options.cost.cacheWrite ?? 0,
    };
  }
  state.sessions.push({ session, cursor: 0 });
  return state.handle;
}

/** Drop every registered script (or just `key`'s). */
export function clearScripts(key?: string): void {
  if (key === undefined) store().clear();
  else store().delete(key);
}

/** The handle for `key`, if anything is registered on it. */
export function getScriptHandle(key: string): ScriptHandle | undefined {
  return store().get(key)?.handle;
}

/**
 * JSON script file shape (`AGENTIC_PI_SCRIPT_FILE`): key → turns, or key →
 * sessions. `match` is a substring here (no RegExp in JSON); `expect` is not
 * available.
 */
export type ScriptFile = Record<
  string,
  ScriptedTurn[] | { sessions: Array<{ match?: string; turns: ScriptedTurn[] }> }
>;

/** Register every session in a JSON script file. Returns the keys loaded. */
export function loadScriptFile(path: string): string[] {
  let parsed: ScriptFile;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as ScriptFile;
  } catch (err) {
    throw new Error(`scripted provider: cannot read script file ${path}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`scripted provider: script file ${path} must be a JSON object keyed by script key`);
  }
  for (const [key, entry] of Object.entries(parsed)) {
    if (Array.isArray(entry)) {
      registerScript(key, entry);
    } else if (entry && Array.isArray(entry.sessions)) {
      for (const s of entry.sessions) registerScript(key, { match: s.match, turns: s.turns });
    } else {
      throw new Error(`scripted provider: script file ${path}: key "${key}" must be turns[] or { sessions }`);
    }
  }
  return Object.keys(parsed);
}

function textOf(content: Message["content"] | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((b) => (b as { type: string; text?: string }).text ?? "")
    .filter((t) => t.length > 0)
    .join("\n");
}

function promptMatches(match: string | RegExp | undefined, prompt: string): boolean {
  if (match === undefined) return true;
  if (typeof match === "string") return prompt.includes(match);
  // A g/y RegExp's test() advances lastIndex, which would make the next run's
  // test start mid-string and miss; always test from the start.
  match.lastIndex = 0;
  return match.test(prompt);
}

function bindSession(state: KeyState, conversationId: string, prompt: string): SessionState | undefined {
  const bound = state.sessions.find((s) => s.boundTo === conversationId);
  if (bound) return bound;
  const next = state.sessions.find((s) => s.boundTo === undefined && promptMatches(s.session.match, prompt));
  if (next) next.boundTo = conversationId;
  return next;
}

function buildMessage(
  key: string,
  turnIndex: number,
  turn: ScriptedTurn,
  model: Model<Api>,
): AssistantMessage {
  const content: (TextContent | ThinkingContent | ToolCall)[] = [];
  if (turn.thinking) content.push({ type: "thinking", thinking: turn.thinking });
  if (turn.text) content.push({ type: "text", text: turn.text });
  (turn.toolCalls ?? []).forEach((c, i) => {
    content.push({
      type: "toolCall",
      id: c.id ?? `${key}-t${turnIndex}-c${i}`,
      name: c.name,
      arguments: c.args,
    });
  });
  const u = turn.usage ?? { input: 0, output: 0 };
  const usage = {
    input: u.input,
    output: u.output,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
    totalTokens: u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  usage.cost = calculateCost(model, usage);
  const stopReason = turn.stopReason ?? ((turn.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop");
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    ...(stopReason === "error"
      ? { errorMessage: turn.errorMessage ?? `scripted/${key} turn ${turnIndex} scripted an error` }
      : {}),
    timestamp: Date.now(),
  };
}

function failureMessage(model: Model<Api>, message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

function pushMessage(stream: AssistantMessageEventStream, message: AssistantMessage): void {
  const partial: AssistantMessage = { ...message, content: [] };
  stream.push({ type: "start", partial: { ...partial } });
  message.content.forEach((block, index) => {
    partial.content = [...partial.content, block];
    if (block.type === "text") {
      stream.push({ type: "text_start", contentIndex: index, partial: { ...partial } });
      stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial: { ...partial } });
      stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: { ...partial } });
    } else if (block.type === "thinking") {
      stream.push({ type: "thinking_start", contentIndex: index, partial: { ...partial } });
      stream.push({ type: "thinking_delta", contentIndex: index, delta: block.thinking, partial: { ...partial } });
      stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: { ...partial } });
    } else {
      stream.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
      stream.push({
        type: "toolcall_delta",
        contentIndex: index,
        delta: JSON.stringify(block.arguments),
        partial: { ...partial },
      });
      stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: { ...partial } });
    }
  });
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } else {
    stream.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message });
  }
  stream.end(message);
}

/**
 * Replay one turn for `key`. The error text deliberately avoids words pi's
 * retry classifier treats as transient (`server error`, `overloaded`, 5xx…):
 * a script failure must end the run, not sit in exponential backoff.
 */
function replay(
  key: string,
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
): AssistantMessage {
  const state = store().get(key);
  const messages = context.messages;
  const prompt = textOf(messages.find((m) => m.role === "user")?.content);
  const fail = (turn: number, message: string): AssistantMessage => {
    state?.handle.failures.push({ key, turn, message });
    return failureMessage(model, message);
  };
  if (!state) {
    return fail(0, `scripted provider: no script registered for key "${key}" (model scripted/${key})`);
  }
  const session = bindSession(state, options?.sessionId ?? "default", prompt);
  if (!session) {
    return fail(
      0,
      `scripted provider: every script session for key "${key}" is already bound and none is left for this run (prompt: ${JSON.stringify(prompt.slice(0, 120))})`,
    );
  }
  const turnIndex = session.cursor;
  let lastAssistant = -1;
  messages.forEach((m, i) => {
    if (m.role === "assistant") lastAssistant = i;
  });
  const ctx: ScriptedTurnContext = {
    key,
    turn: turnIndex,
    messages,
    toolResults: messages
      .slice(lastAssistant + 1)
      .filter((m): m is ToolResultMessage => m.role === "toolResult"),
    prompt,
  };
  state.handle.calls.push(ctx);
  const turn = session.session.turns[turnIndex];
  if (!turn) {
    return fail(
      turnIndex,
      `scripted provider: script for key "${key}" exhausted — the model was called for turn ${turnIndex} but the script has only ${session.session.turns.length} turn(s)`,
    );
  }
  session.cursor++;
  if (turn.expect) {
    try {
      turn.expect(ctx);
    } catch (err) {
      return fail(
        turnIndex,
        `scripted provider: expect() failed for key "${key}" turn ${turnIndex}: ${(err as Error).message}`,
      );
    }
  }
  return buildMessage(key, turnIndex, turn, model);
}

/**
 * A pi-ai `Provider` serving one model, `scripted/<key>`. Register it with
 * `modelRegistry.registerProvider(provider)`; the runner does this on its own
 * for any `scripted/` model spec. If nothing is registered in-process for
 * `key` and `AGENTIC_PI_SCRIPT_FILE` is set, the file is loaded first.
 */
export function createScriptedProvider(key: string): Provider {
  if (!store().has(key) && process.env[SCRIPT_FILE_ENV]) {
    loadScriptFile(process.env[SCRIPT_FILE_ENV]);
  }
  const cost = store().get(key)?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const streamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    // Pushed on a microtask so the caller has attached its consumer first —
    // the same ordering a network-backed provider gives.
    queueMicrotask(() => pushMessage(stream, replay(model.id, model, context, options)));
    return stream;
  };
  return createProvider({
    id: SCRIPTED_PROVIDER_ID,
    name: "Scripted (test)",
    auth: { apiKey: { name: "Scripted", resolve: async () => ({ auth: {} }) } },
    models: [
      {
        id: key,
        name: `scripted/${key}`,
        api: SCRIPTED_API,
        provider: SCRIPTED_PROVIDER_ID,
        baseUrl: "http://localhost:0",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 1_000_000,
        maxTokens: 64_000,
      },
    ],
    api: { stream: streamSimple, streamSimple },
  });
}
