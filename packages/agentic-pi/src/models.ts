/**
 * Resolve a "provider/model_id" string to a Pi Model object.
 *
 * Falls back to the ModelRegistry for custom models when a provider/id is not
 * recognised by the built-in registry.
 */

// pi 0.80 moved the static catalog read off the pi-ai root: `getModel` now lives
// in providers/all as `getBuiltinModel` (the root/`compat` aliases are deprecated).
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ProviderEndpointOverrides } from "./providers.js";

export function parseModelSpec(spec: string): { provider: string; modelId: string } {
  const idx = spec.indexOf("/");
  if (idx < 0) throw new Error(`model spec must be 'provider/id', got '${spec}'`);
  const provider = spec.slice(0, idx);
  const modelId = spec.slice(idx + 1);
  if (!provider || !modelId) {
    throw new Error(`model spec must be 'provider/id', got '${spec}'`);
  }
  return { provider, modelId };
}

export function resolveModel(
  spec: string,
  registry: ModelRegistry,
  overrides: ProviderEndpointOverrides = {},
): Model<any> {
  const model = findModel(spec, registry, overrides);
  // Set on the resolved model, not through registerProvider: pi's extension
  // seam applies only `baseUrl` to a built-in provider's models and drops
  // `compat`. The session runs the model object this returns.
  const threads = overrides[parseModelSpec(spec).provider]?.messageThreads;
  if (threads === undefined || model.api !== "anthropic-messages") return model;
  return { ...model, compat: { ...model.compat, supportsMessageThreads: threads } };
}

function findModel(spec: string, registry: ModelRegistry, overrides: ProviderEndpointOverrides): Model<any> {
  const { provider, modelId } = parseModelSpec(spec);

  // An endpoint override (lastlight#373) was registered on the runtime, so the
  // REGISTRY is authoritative for that provider — it composes the override over
  // the built-in entry. Checking the static catalog first would hand back the
  // vendor's baseUrl and quietly ignore the gateway the operator configured.
  if (overrides[provider]) {
    const overridden = registry.find(provider, modelId);
    if (overridden) return overridden;
  }

  // The types of getBuiltinModel are narrow keyof MODELS — runtime accepts strings.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const builtin = (getBuiltinModel as unknown as (p: string, m: string) => Model<any> | undefined)(
    provider,
    modelId,
  );
  if (builtin) return builtin;

  const custom = registry.find(provider, modelId);
  if (custom) return custom;

  throw new Error(`unknown model: ${spec}`);
}

/**
 * What to ADVERTISE for a model on a provider pi has no catalog entry for, when
 * the caller didn't say. Defaults, deliberately not ceilings: the gateway is the
 * only authority on its own limits, so clamping an operator's larger number to
 * ours would break a legitimately bigger context for no gain — the gateway
 * rejects an over-long request either way, and it does so with an error about
 * its real limit rather than one about ours.
 */
const DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW = 128_000;
const DEFAULT_CUSTOM_MODEL_MAX_TOKENS = 16_384;

/**
 * Register each endpoint override on the model runtime, through pi's own
 * `registerProvider` seam (lastlight#373).
 *
 * Two shapes, and the difference is whether pi's catalog knows the model:
 *
 *   - **known** — register `{ baseUrl }` alone. pi maps every built-in model of
 *     that provider onto the new base URL and keeps its auth, cost table and
 *     request quirks. One line moves Anthropic to a gateway. `apiKeyEnv` is
 *     added only when the caller named one (a gateway holding its own
 *     credential); leaving it off is what keeps pi's OAuth path working.
 *   - **unknown** — nothing to inherit, so the model being run is defined here:
 *     its api family, its endpoint, and an `$ENV_VAR` API-key reference (pi
 *     resolves that against the process env at request time, so the key is
 *     never embedded in config). Cost is registered as ZERO — a gateway
 *     publishes no price list, so a run against a custom provider reports no
 *     spend rather than a wrong one.
 *
 * Best-effort per provider: a bad entry warns and is skipped rather than
 * failing the run, EXCEPT for the provider of the model being run — that one is
 * the whole point of the override, and continuing would send the prompt to the
 * vendor instead.
 */
export function registerProviderOverrides(
  registry: ModelRegistry,
  overrides: ProviderEndpointOverrides,
  modelSpec: string,
  onWarn: (msg: string) => void = () => undefined,
): void {
  const { provider: runProvider, modelId: runModelId } = parseModelSpec(modelSpec);
  for (const [prefix, override] of Object.entries(overrides)) {
    const isRunProvider = prefix === runProvider;
    try {
      const modelId = isRunProvider ? runModelId : undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const builtin = modelId
        ? (getBuiltinModel as unknown as (p: string, m: string) => Model<any> | undefined)(prefix, modelId)
        : undefined;
      // `apiKeyEnv` is set only when the caller named the key env var. Passing
      // it takes credential resolution away from pi, so for a provider whose
      // endpoint merely moved we leave it off and pi's own resolution — env var,
      // stored credential, OAuth subscription token — keeps working.
      const auth = override.apiKeyEnv ? { apiKey: `$${override.apiKeyEnv}` } : {};
      const headers = override.headers ? { headers: override.headers } : {};
      if (builtin) {
        registry.registerProvider(prefix, { baseUrl: override.baseUrl, ...auth, ...headers });
        continue;
      }
      if (!modelId) {
        // Not the model we're running and not obviously built-in: a baseUrl-only
        // registration still moves that provider's catalog if it has one.
        registry.registerProvider(prefix, { baseUrl: override.baseUrl, ...auth, ...headers });
        continue;
      }
      registry.registerProvider(prefix, {
        name: prefix,
        baseUrl: override.baseUrl,
        api: override.api ?? "openai-completions",
        apiKey: `$${override.apiKeyEnv ?? defaultApiKeyEnv(prefix)}`,
        ...headers,
        models: [
          {
            id: modelId,
            name: modelId,
            api: override.api ?? "openai-completions",
            baseUrl: override.baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: override.contextWindow ?? DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW,
            maxTokens: override.maxTokens ?? DEFAULT_CUSTOM_MODEL_MAX_TOKENS,
          },
        ],
      });
    } catch (err) {
      const msg = `provider override for '${prefix}' rejected: ${err instanceof Error ? err.message : String(err)}`;
      if (isRunProvider) throw new Error(msg);
      onWarn(msg);
    }
  }
}

function defaultApiKeyEnv(prefix: string): string {
  return `${prefix.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}
