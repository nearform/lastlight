/**
 * The dashboard's hand-mirrored view of the per-repo config, pinned against
 * the real one.
 *
 * `apps/server/dashboard/` has no import edge to core (it is a separate Vite
 * app), so `RepoMergedConfig` / `RepoConfigSources` exist there as a hand-typed
 * copy and the Config tab renders a hardcoded `SECTIONS` list. Both drifted:
 * `fix` / `dependencies` / `review` shipped with per-leaf provenance on the
 * endpoint and were invisible in the UI for a release, because nothing failed
 * when the copy stopped matching (#256).
 *
 * This is that missing failure. It reads the dashboard sources as TEXT rather
 * than importing them — the SPA is not part of the server's TS program, and
 * the point is to catch a block added to the server type and forgotten in the
 * copy, which is a source-level fact.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
  defaultFixConfig,
  defaultDependenciesConfig,
  defaultNotificationsConfig,
} from "lastlight-shared/config-types";
// The COMPLETE review block (durations included) is derived from config/default.yaml by core (#385).
import { defaultReviewConfig } from "#src/config/config.js";
import type { RepoConfigSources, RepoMergedConfig } from "lastlight-shared/repo-config-schema";

const DASHBOARD = join(import.meta.dirname, "../../dashboard/src");

const read = (rel: string) => readFileSync(join(DASHBOARD, rel), "utf8");

/**
 * Every block a resolved repo config carries. Typed against the real
 * `RepoMergedConfig`, so ADDING a block to that interface makes this object a
 * compile error here until it is listed — which is the point at which someone
 * has to look at the dashboard.
 */
const BLOCKS: Record<keyof RepoMergedConfig, true> = {
  models: true,
  variants: true,
  disabled: true,
  approval: true,
  autonomy: true,
  fix: true,
  dependencies: true,
  review: true,
  notifications: true,
  gate: true,
  services: true,
  sandbox: true,
};

/** The blocks that carry per-leaf provenance — every one but `services`, which is always the repo's. */
const SOURCED: Record<keyof RepoConfigSources, true> = {
  models: true,
  variants: true,
  disabled: true,
  approval: true,
  autonomy: true,
  fix: true,
  dependencies: true,
  review: true,
  notifications: true,
  gate: true,
};

describe("dashboard's per-repo config mirror", () => {
  it("declares every block on both mirrored interfaces", () => {
    const api = read("api.ts");
    const merged = api.slice(
      api.indexOf("export interface RepoMergedConfig"),
      api.indexOf("export interface RepoConfigSources"),
    );
    const sources = api.slice(
      api.indexOf("export interface RepoConfigSources"),
      api.indexOf("export interface RepoConfigBundle"),
    );
    expect(merged).not.toBe("");
    expect(sources).not.toBe("");

    for (const block of Object.keys(BLOCKS)) {
      expect(merged, `RepoMergedConfig is missing "${block}"`).toContain(`${block}:`);
    }
    for (const block of Object.keys(SOURCED)) {
      expect(sources, `RepoConfigSources is missing "${block}"`).toContain(`${block}:`);
    }
  });

  it("renders every block in the Config tab's section list", () => {
    const pane = read("components/RepoConfigPane.tsx");
    const sections = /const SECTIONS = \[([^\]]*)\]/.exec(pane)?.[1] ?? "";
    const listed = [...sections.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

    // A block on the type but not in this list is a value the endpoint returns
    // with provenance and the operator never sees.
    expect(listed.sort()).toEqual(Object.keys(BLOCKS).sort());
  });

  it("covers every leaf of the two flat policy blocks — the tab renders leaves, not blocks", () => {
    // `toLeaves` walks each section's own keys, so a NEW LEAF needs no
    // dashboard change. This asserts that property holds rather than listing
    // the leaves: if a block ever stops being a flat record of scalars, the
    // renderer's one-row-per-key assumption breaks silently.
    //
    // `review` left this list when `review.analysis` landed — see the nesting
    // test below, which is where it is now covered.
    for (const block of [defaultFixConfig(), defaultDependenciesConfig()]) {
      for (const [key, value] of Object.entries(block)) {
        expect(
          value === null || typeof value !== "object" || Array.isArray(value),
          `${key} is a nested object — RepoConfigPane renders one row per key`,
        ).toBe(true);
      }
    }
  });

  it("descends into the blocks that nest — `notifications` and `review.analysis`", () => {
    // `notifications` broke the flat-record assumption above first
    // (`slack.channel`), and `review.analysis` (the evidence pipeline, WP0) is
    // the second. The endpoint keys their provenance by the DOTTED leaf, so the
    // renderer has to walk into a nested value and join the path — otherwise the
    // row reads `notifications.slack = [object Object]` with a provenance of
    // "default", hiding the value the tab exists to show.
    expect(typeof defaultNotificationsConfig().slack).toBe("object");
    expect(typeof defaultReviewConfig().analysis).toBe("object");

    const pane = read("components/RepoConfigPane.tsx");
    expect(pane, "toLeaves no longer descends into a nested section").toContain("walk(value, leaf)");
  });
});
