import { defineConfig } from "vitest/config";
import { resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * The end-to-end suite (`pnpm --filter lastlight-core test:e2e`): boots the
 * real server in-process against a fake GitHub with scripted agent models — see
 * tests/e2e/harness.ts. Kept out of the default `vitest run` (whose include is
 * `tests/**\/*.test.ts`; these are `*.e2e.test.ts` and excluded there too).
 *
 * Files run SERIALLY: each boots a server that owns process-wide state (env,
 * runtime config, asset roots). Timeouts are generous on purpose — real git,
 * real sandbox provisioning and real workflow phases run on slow CI hosts too.
 */
export default defineConfig({
  resolve: {
    alias: {
      "#src": resolve(__dirname, "src"),
      // The built-in workflows (apps/server/workflows/*.ts), outside src/.
      "#workflows": resolve(__dirname, "workflows"),
      // The public workflow module a built-in imports by its package name
      // (src/workflows/public.ts; tsconfig.json `paths` says the same to tsc).
      "lastlight-core/workflows": resolve(__dirname, "src/workflows/public.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/e2e/**/*.e2e.test.ts"],
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 120_000,
    env: {
      LASTLIGHT_LOCAL_DEV: "1",
      LASTLIGHT_SKIP_DOTENV: "1",
      LOG_LEVEL: process.env.LOG_LEVEL || "fatal",
    },
  },
});
