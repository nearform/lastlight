/**
 * The one Slack escaping helper for text the harness did not write: an issue
 * or PR title, an agent's step detail or footer, an approval prompt, a model's
 * digest summary. Every notify surface that puts such text into Slack mrkdwn
 * runs it through {@link slackSafe} (the progress blocks and their fallback
 * text, the approval prompt, the weekly digest), and the connector's
 * `markdownToSlackMrkdwn` escapes again on the way out, so a caller that
 * forgets still cannot mention a channel.
 *
 * Pure and dependency-free so both `blocks.ts` and `digest-blocks.ts` can use
 * it without importing each other.
 */

/**
 * Neutralize Slack's control sequences in text we did not write.
 *
 * `<!channel>`, `<!here>` and `<@U123>` are not markup a formatter strips —
 * Slack interprets them on the way in, so an issue titled `<!channel> ship it`
 * notifies everyone in the channel every Monday morning. Escaping the three
 * characters Slack reserves is the documented fix and it is enough: the
 * sequences all require a literal `<`.
 */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Text that did not come from the harness made safe for mrkdwn BEFORE any
 * markdown is converted: control characters dropped, `&` `<` `>` escaped so
 * no `<!channel>`, `<@U…>` or `<url|label>` survives. `noLinks` also breaks
 * the markdown link opener `](`, so the conversion cannot build a
 * `<url|label>` out of it: for text where no link belongs (an issue title).
 */
export function slackSafe(text: string, opts: { noLinks?: boolean } = {}): string {
  const out = escapeSlack(
    // eslint-disable-next-line no-control-regex
    text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, ""),
  );
  return opts.noLinks ? out.replace(/\]\(/g, "]\u200b(") : out;
}

/**
 * Text where no link of any kind belongs (a model's summary, which is told
 * never to write a URL): markdown links and images keep only their label,
 * Slack-form `<url|label>` links keep only their label, and every bare
 * `scheme://` or `www.` address (which Slack would auto-link) is replaced by
 * `(link removed)`. Then {@link slackSafe} with `noLinks`. Each pattern is a
 * single linear scan over the text.
 */
export function slackPlain(text: string): string {
  const stripped = text
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/<[a-z][a-z0-9+.-]*:[^<>|\n]*\|([^<>\n]*)>/gi, "$1")
    .replace(/\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s<>]*/gi, "(link removed)")
    .replace(/\bwww\.[^\s<>]+/gi, "(link removed)");
  return slackSafe(stripped, { noLinks: true });
}
