/**
 * The browser-qa driver's visibility steps, run for real against Chromium.
 * Skips where the driver's own `doctor` probe finds no Playwright + Chromium
 * (it is baked into the lastlight-sandbox-qa image, not a workspace dep). To
 * run it, point LASTLIGHT_PLAYWRIGHT at an installed playwright package.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const DRIVER = join(import.meta.dirname, "..", "..", "skills", "browser-qa", "scripts", "agent-browser.mjs");
const hasBrowser = spawnSync(process.execPath, [DRIVER, "doctor"], { timeout: 30_000 }).status === 0;

const PAGE = `<!doctype html>
<button id="toggle" onclick="const s = document.getElementById('late').style;
  setTimeout(() => { s.display = s.display ? '' : 'none' }, 200)">toggle</button>
<div id="html-on">html shown</div>
<div id="html-off" style="display:none">html concealed</div>
<p class="last-on" style="display:none">x</p><p class="last-on">leaf</p>
<p class="first-on">leaf</p><p class="first-on" style="display:none">x</p>
<div id="html-invisible" style="visibility:hidden">x</div>
<svg width="200" height="200">
  <g id="svg-on"><rect width="9" height="9"/><text y="20">svg shown</text></g>
  <g id="svg-off" style="display:none">
    <rect id="svg-off-child" width="9" height="9"/><text y="40">svg concealed</text><text y="50">both places</text>
  </g>
  <g id="late" style="display:none"><rect width="9" height="9"/></g>
  <text y="60">both places</text>
</svg>
<div id="host"></div>
<script>
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
    '<svg style="display:none"><g id="shadow-off"><rect width="9" height="9"/></g></svg>';
</script>`;

interface Step {
  action: string;
  ok: boolean;
  matched?: number;
  error?: string;
}

describe.skipIf(!hasBrowser)("agent-browser visibility steps", () => {
  let dir: string;
  let flows = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-browser-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Run `steps` on PAGE; the leading goto's result is dropped. */
  async function run(steps: Record<string, string>[]): Promise<Step[]> {
    const flow = join(dir, `flow-${++flows}.json`);
    const goto = `data:text/html,${encodeURIComponent(PAGE)}`;
    writeFileSync(flow, JSON.stringify({ steps: [{ goto }, ...steps] }));
    const { stdout } = await promisify(execFile)(process.execPath, [DRIVER, "run", flow, "--out-dir", dir]);
    const [first, ...rest] = JSON.parse(stdout).steps as Step[];
    expect(first).toMatchObject({ action: "goto", ok: true });
    return rest;
  }

  it("passes for visible elements and for hidden ones asserted hidden", async () => {
    const steps = await run([
      { waitFor: "#html-on" },
      { waitFor: "#svg-on" },
      { waitForHidden: "#html-off" },
      { waitForHidden: "#html-invisible" },
      { waitForHidden: "#svg-off" },
      { waitForHidden: "#svg-off-child" },
      { waitForHidden: "#shadow-off" },
      { waitForHidden: "#no-such-element" },
      { assertText: "html shown" },
      { assertText: "svg shown" },
      // The first match is hidden, a later one is on the page.
      { assertText: "both places" },
    ]);
    expect(steps.filter((s) => !s.ok)).toEqual([]);
    expect(steps.filter((s) => s.action === "waitForHidden").map((s) => s.matched)).toEqual([1, 1, 1, 1, 1, 0]);
  });

  it("follows a delayed SVG toggle on and off", async () => {
    const steps = await run([
      { waitForHidden: "#late" },
      { click: "#toggle" },
      { waitFor: "#late" },
      { click: "#toggle" },
      { waitForHidden: "#late" },
    ]);
    expect(steps.filter((s) => !s.ok)).toEqual([]);
  });

  it("fails for hidden elements asserted visible, and the reverse", async () => {
    const wrong: Record<string, string>[] = [
      { waitFor: "#html-off" },
      { waitFor: "#svg-off" },
      { waitFor: "#svg-off-child" },
      { waitFor: "#shadow-off" },
      { waitForHidden: "#svg-on" },
      // A visible element with no child elements is still visible.
      { waitForHidden: "#html-on" },
      // One visible match is enough to fail, wherever it comes in the list.
      { waitForHidden: ".last-on" },
      { waitForHidden: ".first-on" },
      { assertText: "html concealed" },
      { assertText: "svg concealed" },
    ];
    // Each waits out the driver's own 10 s timeout, so run them side by side.
    const results = await Promise.all(wrong.map((step) => run([step])));
    expect(results.map(([r]) => r.ok)).toEqual(wrong.map(() => false));
    expect(results.map(([r]) => r.error).join("\n")).not.toMatch(/Unknown engine|SyntaxError|TypeError/);
  }, 90_000);
});
