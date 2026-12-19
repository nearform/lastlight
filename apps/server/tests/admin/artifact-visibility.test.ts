import { describe, it, expect, vi } from "vitest";
import { createUnsignedArtifactGate, type RepoVisibility } from "#src/admin/artifact-visibility.js";

const managed = (fullName: string) => fullName.toLowerCase().startsWith("acme/");

describe("createUnsignedArtifactGate", () => {
  it("answers true only for a managed public repo", async () => {
    const answers: Record<string, RepoVisibility> = { pub: "public", priv: "private", int: "internal" };
    const lookup = vi.fn(async (_o: string, repo: string) => answers[repo]!);
    const may = createUnsignedArtifactGate({ lookup, isManaged: managed });
    expect(await may("acme", "pub")).toBe(true);
    expect(await may("acme", "priv")).toBe(false);
    expect(await may("acme", "int")).toBe(false);
    expect(await may("other", "pub")).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("fails closed with no client", async () => {
    expect(await createUnsignedArtifactGate({ lookup: null, isManaged: () => true })("acme", "x")).toBe(false);
  });

  it("reuses an answer until its TTL passes, then asks again", async () => {
    let t = 0;
    const lookup = vi.fn(async () => "public" as const);
    const may = createUnsignedArtifactGate({ lookup, isManaged: managed, now: () => t, ttlMs: 1000 });
    await may("acme", "pub");
    t = 999;
    await may("ACME", "Pub"); // same repo, case-insensitively
    expect(lookup).toHaveBeenCalledTimes(1);
    t = 1000;
    await may("acme", "pub");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("remembers a failed lookup only for the short error TTL", async () => {
    let t = 0;
    const lookup = vi.fn(async (): Promise<RepoVisibility> => {
      throw new Error("down");
    });
    const may = createUnsignedArtifactGate({ lookup, isManaged: managed, now: () => t, ttlMs: 10_000, errorTtlMs: 100 });
    expect(await may("acme", "pub")).toBe(false);
    expect(await may("acme", "pub")).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
    t = 100;
    await may("acme", "pub");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("shares one lookup between concurrent requests for a repo", async () => {
    let release!: (v: RepoVisibility) => void;
    const lookup = vi.fn(() => new Promise<RepoVisibility>((r) => (release = r)));
    const may = createUnsignedArtifactGate({ lookup, isManaged: managed });
    const all = Promise.all([may("acme", "pub"), may("acme", "pub"), may("acme", "PUB")]);
    release("public");
    expect(await all).toEqual([true, true, true]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("bounds the cache, evicting the oldest repo", async () => {
    const lookup = vi.fn(async () => "public" as const);
    const may = createUnsignedArtifactGate({ lookup, isManaged: managed, maxEntries: 2 });
    await may("acme", "a");
    await may("acme", "b");
    await may("acme", "c"); // evicts a
    expect(lookup).toHaveBeenCalledTimes(3);
    await may("acme", "c");
    await may("acme", "b");
    expect(lookup).toHaveBeenCalledTimes(3);
    await may("acme", "a");
    expect(lookup).toHaveBeenCalledTimes(4);
  });
});
