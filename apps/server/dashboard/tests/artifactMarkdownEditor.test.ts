// @vitest-environment jsdom
/**
 * The build-asset editor mounts agent-written Markdown. The one rendering test
 * in this package (see vitest.config.ts): what is checked is what reaches the
 * live DOM, which no pure function can show. Raw HTML in the document must
 * never become an element carrying its attributes; the editor instead reports
 * the document as unsupported.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { ArtifactMarkdownEditor } from "../src/components/ArtifactMarkdownEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= NoopResizeObserver;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(markdown: string): Promise<{ host: HTMLElement; unsupported: () => number }> {
  host = document.createElement("div");
  document.body.appendChild(host);
  let calls = 0;
  await act(async () => {
    root = createRoot(host!);
    root.render(
      createElement(ArtifactMarkdownEditor, {
        markdown,
        onChange: () => {},
        onUnsupported: () => {
          calls += 1;
        },
      }),
    );
  });
  // Let the editor's initial import settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return { host, unsupported: () => calls };
}

function handlerAttributes(el: HTMLElement): string[] {
  const found: string[] = [];
  for (const node of [el, ...el.querySelectorAll("*")]) {
    for (const attr of node.getAttributeNames()) {
      if (/^on/i.test(attr)) found.push(`${node.tagName.toLowerCase()}[${attr}]`);
    }
    const href = node.getAttribute("href");
    if (href && /^\s*javascript:/i.test(href)) found.push(`${node.tagName.toLowerCase()}[href=${href}]`);
  }
  return found;
}

describe("ArtifactMarkdownEditor", () => {
  it("renders plain Markdown into the editor", async () => {
    const { host, unsupported } = await mount("# Plan\n\nSome **bold** text.");
    expect(host.querySelector("h1")?.textContent).toBe("Plan");
    expect(unsupported()).toBe(0);
  });

  // Each sample is well-formed for an MDX parser on purpose: a malformed one
  // fails the whole import either way and proves nothing.
  const samples = [
    '<details open ontoggle="window.__ll_ran = 1">\n\nhidden\n\n</details>',
    'Text <img src="x" onerror="window.__ll_ran = 1" /> more.',
    'Text <a href="javascript:window.__ll_ran=1">link</a> more.',
  ];
  for (const sample of samples) {
    it(`never puts a raw HTML element's handler attributes on the DOM: ${sample.slice(0, 24)}`, async () => {
      const { host, unsupported } = await mount(`# Plan\n\n${sample}\n`);
      expect(handlerAttributes(host)).toEqual([]);
      expect(unsupported()).toBeGreaterThan(0);
    });
  }

  it("keeps no javascript: target from a Markdown link", async () => {
    const { host } = await mount("# Plan\n\n[link](javascript:window.__ll_ran=1)\n");
    expect(handlerAttributes(host)).toEqual([]);
  });
});
