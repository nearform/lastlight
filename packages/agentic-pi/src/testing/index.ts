/**
 * `agentic-pi/testing` — test-only helpers. Never imported statically by the
 * library or CLI; the runner dynamic-imports the scripted provider only for a
 * `scripted/<key>` model spec.
 */
export {
  SCRIPTED_PROVIDER_ID,
  SCRIPT_FILE_ENV,
  clearScripts,
  createScriptedProvider,
  getScriptHandle,
  loadScriptFile,
  registerScript,
} from "./scripted-provider.js";
export type {
  RegisterScriptOptions,
  ScriptFile,
  ScriptHandle,
  ScriptedFailure,
  ScriptedSession,
  ScriptedToolCall,
  ScriptedTurn,
  ScriptedTurnContext,
  ScriptedUsage,
} from "./scripted-provider.js";
