/**
 * The S3-compatible `BlobStore` adapter: AWS S3, Cloudflare R2, MinIO, and GCS
 * through its S3 interoperability endpoint.
 *
 * The SDK is imported DYNAMICALLY, on first use, exactly as `pg-client.ts`
 * loads the Postgres drivers: it is a runtime dependency, but a deployment on
 * the default local-fs store never loads it. Nothing at module scope touches
 * `@aws-sdk/*` — a static import here would put the SDK in every process's
 * startup graph.
 *
 * The SDK's TYPES are kept out of the program too. `@aws-sdk/types` and
 * `@smithy/types` declare empty global `ReadableStream` / `Blob` /
 * `RequestInit` interfaces as "merging stubs", and under this workspace's
 * TypeScript 7 + `@types/node` that degrades inference in unrelated files
 * (callback parameters across core turned implicitly `any`). So the SDK is
 * imported through a non-literal specifier, which the compiler does not
 * resolve, and the few calls used here are described by the small structural
 * types below. The MinIO conformance leg (`S3_INTEGRATION=1`) is what holds
 * them to the real SDK.
 *
 * Credentials never come from `config.yaml`. With both
 * `LASTLIGHT_BLOB_S3_ACCESS_KEY_ID` and `LASTLIGHT_BLOB_S3_SECRET_ACCESS_KEY`
 * set (plus an optional `LASTLIGHT_BLOB_S3_SESSION_TOKEN`) those are used;
 * otherwise the SDK's default chain applies (instance or task role, the
 * standard `AWS_*` env, the shared profile). `loadConfig` registers the three
 * values for redaction at boot.
 */
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import {
  assertBlobKey,
  assertBlobPrefix,
  BlobNotFoundError,
  toReadable,
  type BlobBody,
  type BlobStat,
  type BlobStore,
} from "./blob-store.js";

export const S3_CREDENTIAL_ENV = {
  accessKeyId: "LASTLIGHT_BLOB_S3_ACCESS_KEY_ID",
  secretAccessKey: "LASTLIGHT_BLOB_S3_SECRET_ACCESS_KEY",
  sessionToken: "LASTLIGHT_BLOB_S3_SESSION_TOKEN",
} as const;

export interface S3BlobStoreOptions {
  bucket: string;
  /** Required by AWS; R2 wants `auto`. Falls back to the SDK's own resolution. */
  region?: string;
  /** A non-AWS endpoint (R2, MinIO, GCS interop). */
  endpoint?: string;
  /** Prepended to every key, e.g. `lastlight/`. Lets several deployments share a bucket. */
  prefix?: string;
  /** Path-style addressing (`<endpoint>/<bucket>/<key>`); MinIO needs it. */
  forcePathStyle?: boolean;
  /** Explicit credentials; otherwise the env pair above, then the SDK default chain. */
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

/** Explicit credentials from the env pair, or undefined for the SDK default chain. */
export function s3CredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): S3BlobStoreOptions["credentials"] {
  const accessKeyId = env[S3_CREDENTIAL_ENV.accessKeyId]?.trim();
  const secretAccessKey = env[S3_CREDENTIAL_ENV.secretAccessKey]?.trim();
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = env[S3_CREDENTIAL_ENV.sessionToken]?.trim();
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/** Package names, typed as plain strings so the compiler never loads the SDK's declarations. */
const CLIENT_S3: string = "@aws-sdk/client-s3";
const LIB_STORAGE: string = "@aws-sdk/lib-storage";

/** The command shape every `S3Client.send` call takes. */
type Command = object;
type CommandCtor<I> = new (input: I) => Command;

/** The slice of `@aws-sdk/client-s3` this adapter uses. */
interface S3Module {
  S3Client: new (config: Record<string, unknown>) => S3Client;
  PutObjectCommand: CommandCtor<{ Bucket: string; Key: string; Body: Buffer }>;
  GetObjectCommand: CommandCtor<{ Bucket: string; Key: string }>;
  HeadObjectCommand: CommandCtor<{ Bucket: string; Key: string }>;
  ListObjectsV2Command: CommandCtor<{ Bucket: string; Prefix: string; ContinuationToken?: string }>;
  DeleteObjectCommand: CommandCtor<{ Bucket: string; Key: string }>;
  DeleteObjectsCommand: CommandCtor<{ Bucket: string; Delete: { Objects: { Key: string }[]; Quiet: boolean } }>;
}

interface S3Client {
  // One loose signature for every command: each call site below narrows the
  // reply to the fields it reads.
  send(command: Command): Promise<Record<string, unknown>>;
}

/** The slice of `@aws-sdk/lib-storage` this adapter uses. */
interface LibStorage {
  Upload: new (opts: { client: S3Client; params: { Bucket: string; Key: string; Body: Readable } }) => { done(): Promise<unknown> };
}

/** S3 answers a missing object with one of these, depending on the call and the provider. */
function isMissing(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.Code === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

/** Objects per DeleteObjects call: S3's own ceiling. */
const DELETE_BATCH = 1000;

export class S3BlobStore implements BlobStore {
  readonly kind = "s3" as const;
  private readonly prefix: string;
  private client?: Promise<{ client: S3Client; sdk: S3Module }>;

  constructor(private readonly opts: S3BlobStoreOptions) {
    if (!opts.bucket) throw new Error("S3BlobStore needs a bucket");
    const p = opts.prefix ?? "";
    if (p) assertBlobPrefix(p.endsWith("/") ? p : `${p}/`);
    this.prefix = p && !p.endsWith("/") ? `${p}/` : p;
  }

  private connect(): Promise<{ client: S3Client; sdk: S3Module }> {
    this.client ??= (async () => {
      const sdk = (await import(CLIENT_S3)) as S3Module;
      const credentials = this.opts.credentials ?? s3CredentialsFromEnv();
      const client = new sdk.S3Client({
        ...(this.opts.region ? { region: this.opts.region } : {}),
        ...(this.opts.endpoint ? { endpoint: this.opts.endpoint } : {}),
        forcePathStyle: this.opts.forcePathStyle ?? false,
        ...(credentials ? { credentials } : {}),
      });
      return { client, sdk };
    })();
    return this.client;
  }

  private objectKey(key: string): string {
    return this.prefix + key;
  }

  async put(key: string, body: BlobBody): Promise<BlobStat> {
    assertBlobKey(key);
    const { client, sdk } = await this.connect();
    if (typeof body === "string" || body instanceof Uint8Array) {
      const buf = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
      await client.send(new sdk.PutObjectCommand({ Bucket: this.opts.bucket, Key: this.objectKey(key), Body: buf }));
      return { bytes: buf.length };
    }
    // A stream of unknown length: a multipart upload, buffered a part at a time.
    const { Upload } = (await import(LIB_STORAGE)) as LibStorage;
    let bytes = 0;
    const counted = toReadable(body).pipe(
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          cb(null, chunk);
        },
      }),
    );
    await new Upload({ client, params: { Bucket: this.opts.bucket, Key: this.objectKey(key), Body: counted } }).done();
    return { bytes };
  }

  async get(key: string): Promise<Readable> {
    assertBlobKey(key);
    const { client, sdk } = await this.connect();
    try {
      const res = (await client.send(new sdk.GetObjectCommand({ Bucket: this.opts.bucket, Key: this.objectKey(key) }))) as {
        Body?: Readable;
      };
      if (!res.Body) throw new BlobNotFoundError(key);
      return res.Body;
    } catch (err) {
      if (isMissing(err)) throw new BlobNotFoundError(key);
      throw err;
    }
  }

  async stat(key: string): Promise<BlobStat | null> {
    assertBlobKey(key);
    const { client, sdk } = await this.connect();
    try {
      const res = (await client.send(new sdk.HeadObjectCommand({ Bucket: this.opts.bucket, Key: this.objectKey(key) }))) as {
        ContentLength?: number;
      };
      return { bytes: res.ContentLength ?? 0 };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async list(prefix: string): Promise<string[]> {
    assertBlobPrefix(prefix);
    const { client, sdk } = await this.connect();
    const out: string[] = [];
    let token: string | undefined;
    do {
      const res = (await client.send(
        new sdk.ListObjectsV2Command({ Bucket: this.opts.bucket, Prefix: this.objectKey(prefix), ContinuationToken: token }),
      )) as { Contents?: { Key?: string }[]; IsTruncated?: boolean; NextContinuationToken?: string };
      for (const o of res.Contents ?? []) if (o.Key) out.push(o.Key.slice(this.prefix.length));
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out.sort();
  }

  async delete(key: string): Promise<void> {
    assertBlobKey(key);
    const { client, sdk } = await this.connect();
    await client.send(new sdk.DeleteObjectCommand({ Bucket: this.opts.bucket, Key: this.objectKey(key) }));
  }

  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.list(prefix);
    const { client, sdk } = await this.connect();
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      const res = (await client.send(
        new sdk.DeleteObjectsCommand({
          Bucket: this.opts.bucket,
          Delete: { Objects: batch.map((k) => ({ Key: this.objectKey(k) })), Quiet: true },
        }),
      )) as { Errors?: { Key?: string; Code?: string; Message?: string }[] };
      if (res.Errors?.length) {
        const first = res.Errors[0]!;
        throw new Error(`S3 deletePrefix(${prefix}): ${res.Errors.length} object(s) not deleted, first ${first.Key}: ${first.Code} ${first.Message}`);
      }
    }
    return keys.length;
  }
}
