import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggerPort } from "lastlight-workflow-engine";
import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { resetProviderRegistry } from "#src/config/provider-registry.js";
import { redactSecrets, resetSecretsForTest } from "#src/security/secret-redaction.js";
import {
  createBlobStore,
  DEFAULT_RETENTION_DAYS,
  getBlobStore,
  installBlobStore,
  normalizeDurableConfig,
} from "#src/storage/blob-config.js";
import { LocalBlobStore } from "#src/storage/local-blob-store.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { S3BlobStore } from "#src/storage/s3-blob-store.js";
import { moveLegacyUnitSurveyCache } from "#src/storage/legacy-cache-migration.js";

const log = (): LoggerPort => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) as never;

describe("normalizeDurableConfig", () => {
  it("absent means local at <stateDir>/blobs, 90 days", () => {
    expect(normalizeDurableConfig(undefined)).toEqual({
      blobStore: { adapter: "local", root: null },
      retentionDays: DEFAULT_RETENTION_DAYS,
      gateTimeoutHours: null,
    });
    expect(DEFAULT_RETENTION_DAYS).toBe(90);
  });

  it("reads an s3 block", () => {
    const cfg = normalizeDurableConfig({
      blobStore: { adapter: "s3", s3: { bucket: "b", region: "auto", endpoint: "https://x.r2.cloudflarestorage.com", prefix: "ll/" } },
      retentionDays: 30,
    });
    expect(cfg).toEqual({
      blobStore: { adapter: "s3", bucket: "b", region: "auto", endpoint: "https://x.r2.cloudflarestorage.com", prefix: "ll/", forcePathStyle: false },
      retentionDays: 30,
      gateTimeoutHours: null,
    });
  });

  it.each([
    [{ blobStore: { adapter: "gcs" } }, /adapter must be one of local, s3/],
    [{ blobStore: { adapter: "s3", s3: {} } }, /s3\.bucket is required/],
    [{ blobStore: { adapter: "s3", s3: { bucket: "b", endpoint: "not a url" } } }, /not a URL/],
    [{ blobStore: { adapter: "s3", s3: { bucket: "b", endpoint: "ftp://x" } } }, /must be http\(s\)/],
    [{ blobStore: { adapter: "s3", s3: { bucket: "b", endpoint: "https://k:s@x" } } }, /must not carry credentials/],
    [{ blobStore: { adapter: "s3", s3: { bucket: "b", forcePathStyle: "yes" } } }, /forcePathStyle must be true or false/],
    [{ retentionDays: 0 }, /retentionDays/],
    [{ retentionDays: 1.5 }, /retentionDays/],
    [{ gateTimeoutHours: 0 }, /gateTimeoutHours/],
    [{ gateTimeoutHours: "72" }, /gateTimeoutHours/],
  ])("refuses %j", (raw, msg) => {
    expect(() => normalizeDurableConfig(raw)).toThrow(msg);
  });

  it("reads a gate timeout in hours", () => {
    expect(normalizeDurableConfig({ gateTimeoutHours: 72 }).gateTimeoutHours).toBe(72);
  });

  it("builds the configured adapter", () => {
    expect(createBlobStore(normalizeDurableConfig(undefined), "/s")).toBeInstanceOf(LocalBlobStore);
    expect((createBlobStore(normalizeDurableConfig(undefined), "/s") as LocalBlobStore).rootPath()).toBe("/s/blobs");
    expect(createBlobStore(normalizeDurableConfig({ blobStore: { adapter: "s3", s3: { bucket: "b" } } }), "/s")).toBeInstanceOf(S3BlobStore);
  });
});

describe("getBlobStore", () => {
  afterEach(() => installBlobStore(undefined));

  it("falls back to the local store at <stateDir>/blobs before boot installs one", () => {
    const s = getBlobStore("/state");
    expect((s as LocalBlobStore).rootPath()).toBe("/state/blobs");
    expect(getBlobStore("/state")).toBe(s);
  });

  it("returns the installed store once there is one", () => {
    const m = new MemoryBlobStore();
    installBlobStore(m);
    expect(getBlobStore("/state")).toBe(m);
  });
});

describe("durable: through loadConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
    resetProviderRegistry();
    resetSecretsForTest();
  });

  const overlay = (yaml: string) => {
    const dir = mkdtempSync(join(tmpdir(), "ll-durable-cfg-"));
    writeFileSync(join(dir, "config.yaml"), yaml);
    return dir;
  };

  it("ships the defaults", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", "");
    expect(loadConfig().durable).toEqual({ blobStore: { adapter: "local", root: null }, retentionDays: 90, gateTimeoutHours: null });
  });

  it("an overlay that still sets the retired durable.enabled loads, with the key dropped", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay("durable:\n  enabled: true\n  retentionDays: 30\n"));
    const durable = loadConfig().durable;
    expect(durable).toEqual({ blobStore: { adapter: "local", root: null }, retentionDays: 30, gateTimeoutHours: null });
    expect(durable).not.toHaveProperty("enabled");
  });

  it("an overlay selects s3, and a malformed block fails the load", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay("durable:\n  blobStore:\n    adapter: s3\n    s3:\n      bucket: runs\n"));
    expect(loadConfig().durable.blobStore).toMatchObject({ adapter: "s3", bucket: "runs" });
    resetRuntimeConfigForTests();
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay("durable:\n  blobStore:\n    adapter: s3\n"));
    expect(() => loadConfig()).toThrow(/bucket is required/);
  });

  it("registers the S3 credentials for redaction at boot", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", "");
    vi.stubEnv("LASTLIGHT_BLOB_S3_ACCESS_KEY_ID", "AKIAEXAMPLEKEYID0001");
    vi.stubEnv("LASTLIGHT_BLOB_S3_SECRET_ACCESS_KEY", "s3cr3t/value+with=chars");
    loadConfig();
    expect(redactSecrets("id AKIAEXAMPLEKEYID0001 secret s3cr3t/value+with=chars")).toBe("id [REDACTED] secret [REDACTED]");
  });
});

describe("moveLegacyUnitSurveyCache", () => {
  const legacy = () => {
    const state = mkdtempSync(join(tmpdir(), "ll-legacy-cache-"));
    mkdirSync(join(state, "unit-survey-cache", "acme", "widgets"), { recursive: true });
    writeFileSync(join(state, "unit-survey-cache", "acme", "widgets", "k1.json"), '{"ok":true}');
    return state;
  };

  it("moves the old cache into the local store's cache namespace, entries intact", async () => {
    const state = legacy();
    const store = new LocalBlobStore(join(state, "blobs"));
    expect(moveLegacyUnitSurveyCache(state, store, log())).toBe("moved");
    expect(existsSync(join(state, "unit-survey-cache"))).toBe(false);
    expect(await store.list("cache/unit-survey/")).toEqual(["cache/unit-survey/acme/widgets/k1.json"]);
    expect(readFileSync(join(state, "blobs", "cache", "unit-survey", "acme", "widgets", "k1.json"), "utf8")).toBe('{"ok":true}');
    // Idempotent: the second boot finds nothing to do.
    expect(moveLegacyUnitSurveyCache(state, store, log())).toBe("absent");
  });

  it("leaves it alone when the store is not local, or already has a cache", async () => {
    const state = legacy();
    expect(moveLegacyUnitSurveyCache(state, new MemoryBlobStore(), log())).toBe("skipped");
    const store = new LocalBlobStore(join(state, "blobs"));
    await store.put("cache/unit-survey/other/repo/k.json", "{}");
    expect(moveLegacyUnitSurveyCache(state, store, log())).toBe("skipped");
    expect(existsSync(join(state, "unit-survey-cache", "acme", "widgets", "k1.json"))).toBe(true);
  });
});
