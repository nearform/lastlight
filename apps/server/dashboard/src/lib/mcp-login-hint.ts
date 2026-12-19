/**
 * The hint Config → Connections adds when a sign-in fails because the
 * authorization server refused the redirect URI.
 *
 * The dashboard signs in through the instance's PUBLIC callback
 * (`<PUBLIC_URL>/oauth/mcp/callback`). Some providers (Fling, for one) accept
 * only a loopback redirect in dynamic client registration, as RFC 8252 asks of
 * native clients, and answer `invalid_redirect_uri` (or the broader
 * `invalid_client_metadata`). The CLI signs in through a loopback listener, so
 * it is the way through for those.
 */
const REDIRECT_REFUSED = /invalid_redirect_uri|invalid_client_metadata|redirect/i;

export function mcpLoginHint(server: string, message: string): string | undefined {
  if (!REDIRECT_REFUSED.test(message)) return undefined;
  return `This provider may refuse a non-loopback redirect URI. Sign in from a terminal instead: lastlight mcp login ${server}`;
}
