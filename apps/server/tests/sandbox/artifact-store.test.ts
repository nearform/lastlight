import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { LocalArtifactBackend } from "#src/sandbox/artifact-backend.js";
import { ArtifactBusy, ArtifactTooLarge, createArtifactStore } from "#src/sandbox/artifact-store.js";

/** Stage `entries` (relPath → content) under a scratch dir and tar up the
 *  `.lastlight` subtree via system `tar` — mirrors the brief's sketch. The
 *  staging dir is removed once the archive is built; only the small
 *  `.tar.gz` (outside the staging dir) survives for the caller to read. */
function buildGzTar(entries: Record<string, string>): string {
  const staging = mkdtempSync(join(tmpdir(), "ll-artifact-tar-"));
  try {
    for (const [relPath, content] of Object.entries(entries)) {
      const dest = join(staging, relPath);
      mkdirSync(join(dest, ".."), { recursive: true });
      writeFileSync(dest, content);
    }
    const tarPath = join(tmpdir(), `ll-artifact-bundle-${randomUUID()}.tar.gz`);
    execFileSync("tar", ["-czf", tarPath, "-C", staging, ".lastlight"]);
    return tarPath;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Build one 512-byte USTAR header (regular file), including checksum. */
function ustarHeader(name: string, size: number, typeflag = "0"): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, "utf8");
  buf.write("0000644\0", 100, "utf8"); // mode
  buf.write("0000000\0", 108, "utf8"); // uid
  buf.write("0000000\0", 116, "utf8"); // gid
  buf.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "utf8"); // size
  buf.write("00000000000\0", 136, "utf8"); // mtime
  buf.write("        ", 148, "utf8"); // chksum placeholder (8 spaces)
  buf.write(typeflag, 156, "utf8"); // typeflag ("0" = regular file)
  buf.write("ustar\0", 257, "utf8"); // magic
  buf.write("00", 263, "utf8"); // version
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  return buf;
}

function tarEntry(name: string, content: string, typeflag = "0"): Buffer {
  const data = Buffer.from(content, "utf8");
  const header = ustarHeader(name, data.length, typeflag);
  const padLen = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padLen)]);
}

/**
 * Hand-craft a gzipped tar (bypassing the tar CLI's own creation-time path
 * sanitization — GNU tar rewrites a CLI-built `../x` member name to a bare
 * `x` at creation time) with one entry literally named `../escape-raw.txt`.
 * This is the realistic threat model: a compromised sandbox pod building its
 * own tar bytes directly, not shelling out to `tar` to create the archive.
 */
function buildRawTraversalTarGz(): string {
  const tar = Buffer.concat([
    tarEntry("../escape-raw.txt", "evil"),
    Buffer.alloc(1024), // two zero blocks: end-of-archive marker
  ]);
  const tarPath = join(tmpdir(), `ll-artifact-raw-${randomUUID()}.tar.gz`);
  writeFileSync(tarPath, gzipSync(tar));
  return tarPath;
}

/** One PAX extended-header record (`"<len> <key>=<value>\n"`, len counting itself). */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (`${len}${body}`.length !== len) len += 1;
  return `${len}${body}`;
}

function rawTarGz(...entries: Buffer[]): string {
  const tarPath = join(tmpdir(), `ll-artifact-raw-${randomUUID()}.tar.gz`);
  writeFileSync(tarPath, gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
  return tarPath;
}

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), "ll-artifacts-"));
}

describe("ArtifactStore", () => {
  it("register/resolve round-trips a token; an unknown token resolves undefined", () => {
    const backend = new LocalArtifactBackend(freshRoot);
    const store = createArtifactStore(backend);

    const token = store.register("run-1");

    expect(store.resolve(token)).toBe("run-1");
    expect(store.resolve("not-a-real-token")).toBeUndefined();
  });

  it("unpacks a gzipped tar's .lastlight/ entries via the backend", async () => {
    const root = freshRoot();
    const backend = new LocalArtifactBackend(() => root);
    const store = createArtifactStore(backend);
    const token = store.register("run-2");

    const tarPath = buildGzTar({
      ".lastlight/pr-review/findings.json": '{"summary":"ok"}',
    });

    await store.unpack(token, createReadStream(tarPath));

    expect(readFileSync(join(root, ".lastlight/pr-review/findings.json"), "utf8")).toBe(
      '{"summary":"ok"}',
    );
  });

  it("rejects a tar entry that escapes .lastlight/ via ../", async () => {
    const root = freshRoot();
    const backend = new LocalArtifactBackend(() => root);
    const store = createArtifactStore(backend);
    const token = store.register("run-3");

    // Build an archive whose one entry is literally named "../escape.txt" —
    // tar -C into a nested dir and reference a sibling file one level above it.
    const base = mkdtempSync(join(tmpdir(), "ll-artifact-escape-"));
    const outer = join(base, "outer");
    const inner = join(outer, "inner");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(outer, "escape.txt"), "evil");
    const tarPath = join(base, "escape.tar.gz");
    execFileSync("tar", ["-czf", tarPath, "-C", inner, "../escape.txt"]);

    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow();
  });

  it("rejects a raw hand-crafted tar entry (bypasses tar-CLI creation sanitizing)", async () => {
    const root = freshRoot();
    const backend = new LocalArtifactBackend(() => root);
    const store = createArtifactStore(backend);
    const token = store.register("run-6");

    const tarPath = buildRawTraversalTarGz();

    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow();
    expect(existsSync(join(root, ".lastlight"))).toBe(false);
  });

  it("removes its scratch dir even when the bundle restores a directory without owner write", async () => {
    const root = freshRoot();
    const backend = new LocalArtifactBackend(() => root);
    const store = createArtifactStore(backend);
    const token = store.register("run-ro");
    // A directory member mode 0500 with a file inside it, then an entry outside
    // .lastlight/ so the unpack fails after extraction.
    const dirHeader = ustarHeader("locked/", 0, "5");
    dirHeader.write("0000500\0", 100, "utf8");
    let sum = 0;
    dirHeader.write("        ", 148, "utf8");
    for (const byte of dirHeader) sum += byte;
    dirHeader.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
    const tarPath = rawTarGz(dirHeader, tarEntry("locked/blob", "x".repeat(2048)));
    const scratch = mkdtempSync(join(tmpdir(), "ll-artifact-tmpdir-"));
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow(/outside \.lastlight/);
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      execFileSync("chmod", ["-R", "u+rwx", scratch]);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("throws ArtifactTooLarge when the upload body exceeds the compressed cap", async () => {
    const backend = new LocalArtifactBackend(freshRoot);
    const store = createArtifactStore(backend, { maxBundleBytes: 16 });
    const token = store.register("run-4");

    await expect(
      store.unpack(token, Readable.from([Buffer.alloc(1024, "a")])),
    ).rejects.toThrow(ArtifactTooLarge);
  });

  it("throws ArtifactTooLarge when decompressed bytes exceed the decompressed cap", async () => {
    const root = freshRoot();
    const backend = new LocalArtifactBackend(() => root);
    // Small decompressed cap so the test stays fast; the compressed cap stays
    // at its generous default since the payload below compresses tiny.
    const store = createArtifactStore(backend, { maxDecompressedBytes: 64 * 1024 });
    const token = store.register("run-7");

    // Highly compressible payload: gzip shrinks a multi-MB run of one repeated
    // byte down to a few KB, so the compressed cap stays generous while the
    // decompressed cap trips almost immediately — the zip-bomb scenario.
    const tarPath = buildGzTar({
      ".lastlight/big.bin": "a".repeat(2 * 1024 * 1024),
    });

    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow(ArtifactTooLarge);
    expect(existsSync(join(root, ".lastlight"))).toBe(false);
  });

  it("evict drops the token so a later resolve is undefined", () => {
    const backend = new LocalArtifactBackend(freshRoot);
    const store = createArtifactStore(backend);
    const token = store.register("run-5");

    store.evict(token);

    expect(store.resolve(token)).toBeUndefined();
  });

  it("refuses a GNU sparse member before extracting it", async () => {
    const root = freshRoot();
    const store = createArtifactStore(new LocalArtifactBackend(() => root));
    const token = store.register("run-sparse-gnu");

    // A sparse member declares a logical size far past its stored bytes; the
    // byte caps only see the stored bytes, so the member is refused by type.
    const tarPath = rawTarGz(tarEntry(".lastlight/holes.bin", "x", "S"));

    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow(/sparse/);
    expect(existsSync(join(root, ".lastlight"))).toBe(false);
  });

  it("refuses a PAX sparse member (GNU.sparse.* keys) before extracting it", async () => {
    const root = freshRoot();
    const store = createArtifactStore(new LocalArtifactBackend(() => root));
    const token = store.register("run-sparse-pax");

    const pax = paxRecord("GNU.sparse.major", "1") + paxRecord("GNU.sparse.realsize", String(1024 ** 4));
    const tarPath = rawTarGz(
      tarEntry("./PaxHeaders/holes.bin", pax, "x"),
      tarEntry(".lastlight/GNUSparseFile.0/holes.bin", "x"),
    );

    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow(/sparse/);
    expect(existsSync(join(root, ".lastlight"))).toBe(false);
  });

  it("refuses a device or FIFO member", async () => {
    const store = createArtifactStore(new LocalArtifactBackend(freshRoot));
    const token = store.register("run-fifo");
    const tarPath = rawTarGz(tarEntry(".lastlight/pipe", "", "6"));
    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow(/entry type/);
  });

  it("caps the bytes one token can store across uploads", async () => {
    const root = freshRoot();
    const store = createArtifactStore(new LocalArtifactBackend(() => root), { maxRunBytes: 1500 });
    const token = store.register("run-quota-bytes");

    await store.unpack(token, createReadStream(buildGzTar({ ".lastlight/a.txt": "a".repeat(1000) })));
    // Each upload is under every per-request cap; the second crosses the token's total.
    await expect(
      store.unpack(token, createReadStream(buildGzTar({ ".lastlight/b.txt": "b".repeat(1000) }))),
    ).rejects.toThrow(ArtifactTooLarge);
    expect(existsSync(join(root, ".lastlight/b.txt"))).toBe(false);
    expect(existsSync(join(root, ".lastlight/a.txt"))).toBe(true);
  });

  it("caps the entries one token can store across uploads", async () => {
    const root = freshRoot();
    const store = createArtifactStore(new LocalArtifactBackend(() => root), { maxRunEntries: 3 });
    const token = store.register("run-quota-entries");

    await store.unpack(token, createReadStream(buildGzTar({ ".lastlight/1": "1", ".lastlight/2": "2" })));
    await expect(
      store.unpack(token, createReadStream(buildGzTar({ ".lastlight/3": "3", ".lastlight/4": "4" }))),
    ).rejects.toThrow(ArtifactTooLarge);
    expect(existsSync(join(root, ".lastlight/3"))).toBe(false);
  });

  it("counts hard-linked copies at their full size", async () => {
    const root = freshRoot();
    const store = createArtifactStore(new LocalArtifactBackend(() => root), { maxRunBytes: 1500 });
    const token = store.register("run-quota-links");
    // One 1000-byte file stored once in the tar, extracted twice via a hard link.
    const tarPath = rawTarGz(
      tarEntry(".lastlight/a.txt", "a".repeat(1000)),
      (() => {
        const h = ustarHeader(".lastlight/b.txt", 0, "1");
        h.write(".lastlight/a.txt", 157, "utf8"); // linkname
        h.write("        ", 148, "utf8");
        let sum = 0;
        for (const byte of h) sum += byte;
        h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
        return h;
      })(),
    );
    await expect(store.unpack(token, createReadStream(tarPath))).rejects.toThrow(ArtifactTooLarge);
    expect(existsSync(join(root, ".lastlight"))).toBe(false);
  });
});

describe("artifact store — concurrent uploads", () => {
  /** An upload body that stays open until the test ends it. */
  function openBody(): Readable {
    return new Readable({ read() {} });
  }

  it("refuses a second upload on a token while its first is still unpacking", async () => {
    const root = mkdtempSync(join(tmpdir(), "ll-artifacts-busy-"));
    const store = createArtifactStore(new LocalArtifactBackend(() => root));
    const token = store.register("run-busy");
    const body = openBody();
    const first = store.unpack(token, body);
    await expect(store.unpack(token, Readable.from([Buffer.alloc(0)]))).rejects.toBeInstanceOf(ArtifactBusy);
    body.push(gzipSync(Buffer.from("not a tar")));
    body.push(null);
    await first.catch(() => undefined);
    // Once the first settles the token takes uploads again.
    await expect(store.unpack(token, Readable.from([gzipSync(Buffer.from("x"))]))).rejects.not.toBeInstanceOf(
      ArtifactBusy,
    );
    rmSync(root, { recursive: true, force: true });
  });

  it("bounds unpacks in flight across every token", async () => {
    const root = mkdtempSync(join(tmpdir(), "ll-artifacts-busy-"));
    const store = createArtifactStore(new LocalArtifactBackend(() => root), { maxConcurrentUnpacks: 1 });
    const a = store.register("run-a");
    const b = store.register("run-b");
    const body = openBody();
    const first = store.unpack(a, body);
    await expect(store.unpack(b, Readable.from([Buffer.alloc(0)]))).rejects.toBeInstanceOf(ArtifactBusy);
    body.push(null);
    await first.catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  it("lets one run hold only one harness slot, whatever tokens it was minted", async () => {
    const root = mkdtempSync(join(tmpdir(), "ll-artifacts-busy-"));
    const store = createArtifactStore(new LocalArtifactBackend(() => root), { maxConcurrentUnpacks: 4 });
    // Two turns of one run (the earlier token not yet evicted) and one other run.
    const turn1 = store.register("run-a");
    const turn2 = store.register("run-a");
    const other = store.register("run-b");
    const body = openBody();
    const first = store.unpack(turn1, body);
    await expect(store.unpack(turn2, Readable.from([Buffer.alloc(0)]))).rejects.toBeInstanceOf(ArtifactBusy);
    // Another run still gets a slot.
    await expect(store.unpack(other, Readable.from([gzipSync(Buffer.from("x"))]))).rejects.not.toBeInstanceOf(
      ArtifactBusy,
    );
    body.push(null);
    await first.catch(() => undefined);
    // Once the run's upload settles, the run takes uploads again.
    await expect(store.unpack(turn2, Readable.from([gzipSync(Buffer.from("x"))]))).rejects.not.toBeInstanceOf(
      ArtifactBusy,
    );
    rmSync(root, { recursive: true, force: true });
  });
});
