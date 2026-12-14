import { defineConfig, configDefaults } from "vitest/config";
import { resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "#src": resolve(__dirname, "src"),
    },
  },
  test: {
    // VITEST_MAX_WORKERS caps the fork pool. Unset keeps vitest's default (one
    // worker per core). The guardrails gate sets it: inside the sandbox every
    // package's suite runs at once under turbo, each seeing every HOST core
    // (docker gets --memory but no --cpus), and the oversubscription made a 4 s
    // test time out at 60 s (issue #388).
    ...(process.env.VITEST_MAX_WORKERS ? { maxWorkers: Number(process.env.VITEST_MAX_WORKERS) } : {}),
    environment: "node",
    // Default suite: tests/ tree (mirrors src/). The eval HARNESS now lives in
    // the separate `lastlight-evals` package; core keeps just the slim seam guard
    // (`tests/engine/agent-executor.seam.test.ts`) proving it still forwards
    // `githubApiBaseUrl` into agentic-pi.
    include: ['tests/**/*.test.ts'],
    // The e2e suite boots the whole server per file — its own project and
    // script (`test:e2e`, vitest.e2e.config.ts), never the unit run.
    exclude: [...configDefaults.exclude, 'tests/e2e/**'],
    // Force LASTLIGHT_LOCAL_DEV=1 so any test that touches configureGitAuth
    // (or imports a code path that does) skips the `git config --global`
    // writes that would otherwise overwrite the contributor's real git
    // identity with `last-light[bot]`. Existing tests that explicitly
    // exercise the global-write path can still `delete process.env.LASTLIGHT_LOCAL_DEV`
    // in beforeEach (see tests/engine/git-auth.test.ts).
    //
    // LOG_LEVEL: core's pino logger emits structured JSON at info/warn, which
    // buried the vitest summary under ~65 kB of log lines (issue #385). Default
    // it to `fatal` — the quietest level `resolveLevel()` accepts (it has no
    // `silent`), and only process-startup paths in src/index.ts emit fatal —
    // unless the developer already set LOG_LEVEL (`LOG_LEVEL=debug … vitest`).
    // The logger reads it once at import, so it must be set here, not in a test.
    //
    // LASTLIGHT_SKIP_DOTENV: loadConfig() reads `./.env` from the cwd — which is
    // this package, where contributors keep their real dev `.env`. A
    // `LASTLIGHT_SANDBOX=docker` there beat a test's own overlay and failed it on
    // that machine only (issue #388).
    env: {
      LASTLIGHT_LOCAL_DEV: "1",
      LASTLIGHT_SKIP_DOTENV: "1",
      LOG_LEVEL: process.env.LOG_LEVEL || "fatal",
    },
  },
});
