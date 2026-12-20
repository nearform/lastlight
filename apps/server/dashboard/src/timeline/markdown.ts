import { Marked, type Tokens } from "marked";
import DOMPurify, { type Config } from "dompurify";

/**
 * Markdown from agent and transcript text — which quotes issues, PR comments,
 * fetched pages and anything a prompt injection put there — rendered for the
 * dashboard. The content may only produce what Markdown itself produces:
 *
 * - raw HTML in the source is shown as text, never parsed;
 * - a remote image is not loaded (its URL could carry data out of the run):
 *   it renders as a link, "image: <url>". Only an image served by this
 *   harness's own artifact routes, on this origin, renders inline;
 * - a link keeps only an http(s), mailto or relative target, and always gets
 *   `rel="noopener noreferrer"` and `target="_blank"` from us, never from the
 *   content;
 * - DOMPurify then runs with no `style`, no forms and no embedded documents,
 *   as a second layer behind the renderer.
 */

/** Paths of the harness routes that serve run artifacts (images included). */
const ARTIFACT_PATHS = ["/admin/api/public/artifacts/", "/admin/api/artifacts/"];

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Whether `href` is safe as a link target: http(s), mailto, or a relative URL.
 * Whitespace and control characters are ignored while reading the scheme, as a
 * browser ignores them (`java\tscript:` is `javascript:`).
 */
export function isSafeHref(href: string): boolean {
  const compact = href.replace(/[\x00-\x20\x7f]/g, "").toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(compact);
  if (!scheme) return !compact.startsWith("//") && !compact.startsWith("\\\\") && !compact.startsWith("/\\");
  return scheme[1] === "http" || scheme[1] === "https" || scheme[1] === "mailto";
}

/** Whether an image URL is one of this harness's artifact routes on `origin`. */
export function isOwnArtifactImage(href: string, origin: string): boolean {
  if (!isSafeHref(href)) return false;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return false;
  }
  return url.origin === origin && ARTIFACT_PATHS.some((p) => url.pathname.startsWith(p));
}

function linkHtml(href: string, inner: string, title?: string | null): string {
  const t = title ? ` title="${escapeHtml(title)}"` : "";
  return `<a href="${escapeHtml(href)}"${t} rel="noopener noreferrer" target="_blank">${inner}</a>`;
}

function markdownFor(origin: string): Marked {
  const md = new Marked({ gfm: true, breaks: true });
  md.use({
    renderer: {
      // Raw HTML (block or inline) is text.
      html({ text }: Tokens.HTML | Tokens.Tag): string {
        return escapeHtml(text);
      },
      link(this: { parser: { parseInline(tokens: Tokens.Generic[]): string } }, token: Tokens.Link): string {
        const inner = this.parser.parseInline(token.tokens);
        return isSafeHref(token.href) ? linkHtml(token.href, inner, token.title) : inner;
      },
      image({ href, title, text }: Tokens.Image): string {
        if (isOwnArtifactImage(href, origin)) {
          const t = title ? ` title="${escapeHtml(title)}"` : "";
          return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${t}>`;
        }
        const label = `image: ${escapeHtml(href)}`;
        return isSafeHref(href) ? linkHtml(href, label, title) : label;
      },
    },
  });
  return md;
}

/**
 * The Markdown → HTML step, before DOMPurify: pure, so it is testable without a
 * DOM. `origin` is the dashboard's own origin (which artifact images may load
 * from).
 */
export function markdownToHtml(src: string, origin: string): string {
  return markdownFor(origin).parse(src, { async: false }) as string;
}

/** DOMPurify's settings for rendered Markdown: no inline style, forms or embedded documents. */
export const MARKDOWN_PURIFY_CONFIG: Config = {
  FORBID_TAGS: [
    "style", "form", "input", "button", "textarea", "select", "option", "label", "fieldset",
    "iframe", "frame", "frameset", "object", "embed", "svg", "math", "video", "audio", "source",
    "picture", "link", "meta", "base",
  ],
  FORBID_ATTR: ["style", "srcset", "formaction", "action", "background", "ping"],
  ADD_ATTR: ["target"],
};

let hooksInstalled = false;

/**
 * After sanitizing: every link opens in a new tab with no opener or referrer,
 * whatever the markup said, and an image is kept only from the artifact routes.
 */
function installHooks(origin: string): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      const href = node.getAttribute("href");
      if (href !== null && !isSafeHref(href)) node.removeAttribute("href");
      node.setAttribute("rel", "noopener noreferrer");
      node.setAttribute("target", "_blank");
    } else if (node.tagName === "IMG") {
      const src = node.getAttribute("src") ?? "";
      if (!isOwnArtifactImage(src, origin)) node.parentNode?.removeChild(node);
    }
  });
}

export function renderMarkdown(src: string): string {
  const origin = globalThis.location?.origin ?? "";
  installHooks(origin);
  return DOMPurify.sanitize(markdownToHtml(src, origin), MARKDOWN_PURIFY_CONFIG) as string;
}
