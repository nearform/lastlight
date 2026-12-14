/**
 * The S3 adapter against a real S3-compatible server (MinIO in CI). Opt-in:
 * `S3_INTEGRATION=1`, plus `S3_TEST_ENDPOINT` (default http://127.0.0.1:9000),
 * `S3_TEST_BUCKET` (default lastlight-test, created if missing) and the
 * credentials in `LASTLIGHT_BLOB_S3_ACCESS_KEY_ID` /
 * `LASTLIGHT_BLOB_S3_SECRET_ACCESS_KEY`. Each test gets its own key prefix, so
 * runs never see each other's objects.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { S3BlobStore } from "#src/storage/s3-blob-store.js";
import { describeBlobStoreConformance } from "./blob-store-conformance.js";

const enabled = process.env.S3_INTEGRATION === "1";
const endpoint = process.env.S3_TEST_ENDPOINT || "http://127.0.0.1:9000";
const bucket = process.env.S3_TEST_BUCKET || "lastlight-test";
const runPrefix = `conformance-${randomUUID().slice(0, 8)}`;

const opts = (prefix: string) => ({ bucket, endpoint, region: "us-east-1", forcePathStyle: true, prefix });

let bucketReady: Promise<void> | undefined;
async function ensureBucket(): Promise<void> {
  bucketReady ??= (async () => {
    const sdk = (await import(String("@aws-sdk/client-s3"))) as {
      S3Client: new (c: object) => { send(c: object): Promise<unknown> };
      CreateBucketCommand: new (i: object) => object;
    };
    const client = new sdk.S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.LASTLIGHT_BLOB_S3_ACCESS_KEY_ID ?? "",
        secretAccessKey: process.env.LASTLIGHT_BLOB_S3_SECRET_ACCESS_KEY ?? "",
      },
    });
    try {
      await client.send(new sdk.CreateBucketCommand({ Bucket: bucket }));
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
    }
  })();
  return bucketReady;
}

describe.skipIf(!enabled)("S3BlobStore (S3_INTEGRATION)", () => {
  // A fresh server's first bucket can take seconds (SeaweedFS allocates its
  // first volume then); that cost belongs to setup, not to the first test.
  beforeAll(async () => {
    await ensureBucket();
    // …and its first object write (volume growth), so warm that too.
    const warm = new S3BlobStore(opts(`${runPrefix}/warm`));
    await warm.put("probe", "x");
    await warm.delete("probe");
  }, 120_000);
  let n = 0;
  describeBlobStoreConformance("s3", async () => {
    await ensureBucket();
    return new S3BlobStore(opts(`${runPrefix}/${n++}`));
  });

  it("keeps deployments sharing a bucket apart by prefix", async () => {
    await ensureBucket();
    const a = new S3BlobStore(opts(`${runPrefix}/share-a`));
    const b = new S3BlobStore(opts(`${runPrefix}/share-b`));
    await a.put("k", "from a");
    expect(await b.list("")).toEqual([]);
    expect(await b.stat("k")).toBeNull();
  });

  it("deletePrefix pages past one DeleteObjects batch", async () => {
    await ensureBucket();
    const s = new S3BlobStore(opts(`${runPrefix}/many`));
    await Promise.all(Array.from({ length: 1005 }, (_, i) => s.put(`m/${String(i).padStart(4, "0")}`, "v")));
    expect((await s.list("m/")).length).toBe(1005);
    expect(await s.deletePrefix("m/")).toBe(1005);
    expect(await s.list("")).toEqual([]);
  }, 120_000);

  afterAll(async () => {
    if (enabled) await new S3BlobStore(opts(runPrefix)).deletePrefix("");
  });
});
