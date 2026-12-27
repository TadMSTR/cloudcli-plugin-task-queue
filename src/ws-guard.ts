/**
 * WebSocket upgrade authorization.
 *
 * Extracted from server.ts for the same reason control-api.ts was: server.ts calls
 * server.listen() at import time, so a test that imports it boots a real listener.
 * The decision is a pure function of (peer address, Origin header, allowlist).
 */

// req.socket.remoteAddress spellings for a loopback peer. Node reports the
// IPv4-mapped form on a dual-stack socket, so all three are the same peer.
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export interface UpgradeDecision {
  allow: boolean;
  /** Populated only when allow is false — logged, never sent to the client. */
  reason?: string;
}

/**
 * The Origin values a browser leg may present. CLOUDCLI_ORIGIN is how the operator
 * actually reaches CloudCLI; the two literals are the local-dev defaults.
 */
export function allowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    env.CLOUDCLI_ORIGIN ?? '',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
  ].filter(Boolean);
}

/**
 * Gate on the peer, then on the Origin if one is present.
 *
 * The peer check is the real boundary: the server binds 127.0.0.1 on an ephemeral
 * port, so a non-loopback peer cannot legitimately occur and is refused outright.
 *
 * A loopback peer with NO Origin is CloudCLI's own plugin WS proxy — it uses the
 * `ws` client library, which sends no Origin header unless one is passed explicitly,
 * and that leg is already authenticated by CloudCLI's verifyClient before the proxy
 * is invoked. A loopback peer WITH an Origin is a browser reaching the port directly
 * and must still match the allowlist.
 */
export function evaluateUpgrade(
  peer: string | undefined,
  origin: string | undefined,
  allowed: string[],
): UpgradeDecision {
  if (!peer || !LOOPBACK_PEERS.has(peer)) {
    return { allow: false, reason: `non-loopback peer: ${peer ?? '<unknown>'}` };
  }
  if (origin && !allowed.includes(origin)) {
    return { allow: false, reason: `origin not allowed: ${origin}` };
  }
  return { allow: true };
}

/**
 * True when an HTTP request's Host header names this server on a loopback name, at its
 * own port. Every route and the WS upgrade check it first (KB NE-22).
 *
 * WHY. The server binds 127.0.0.1, and its routes have no auth of their own: CloudCLI's
 * plugin proxy authenticates the operator and then calls this port. Loopback binding stops
 * other hosts, not other origins in the operator's browser. A page that rebinds its own
 * hostname to 127.0.0.1 is same-origin with this port and can read /tasks and POST
 * /tasks/:id/start, which since v0.15.0 launches a session with permission checks
 * bypassed. Its requests carry the page's hostname in Host, so refusing any Host but a
 * loopback name ends that path.
 *
 * CloudCLI's proxy builds its request with `hostname: '127.0.0.1'` and forwards no client
 * Host, so Node sends `127.0.0.1:<port>`; the `ws` client does the same for the upgrade.
 * The port is required and must be this server's: a Host for another loopback port is
 * not a request for this one.
 */
export function loopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host.toLowerCase());
}

/**
 * Why an HTTP request looks like a cross-site browser request rather than CloudCLI's proxy,
 * or null if it doesn't. Checked right after loopbackHost, before any route.
 *
 * WHY (CodeRabbit CR-04, task-queue-plugin-qol-2026-12). The Host check stops a rebound page,
 * not a page on another origin that POSTs to `http://127.0.0.1:<port>/tasks/<id>/start`. The
 * browser sends that as a "simple" request, with no preflight, so long as its Content-Type is
 * text/plain, form-urlencoded or multipart. It can't read the answer, but the Start has
 * already happened. Two checks end it:
 *
 * - a POST must say `application/json`. A page can only send that after a CORS preflight,
 *   which this server never answers. CloudCLI's proxy forwards the browser's
 *   `application/json`, or defaults to it, so the tab is unaffected.
 * - an Origin, when present, must be on the allowlist. The proxy forwards no Origin, and a
 *   browser adds one to every cross-origin request.
 */
export function crossSiteRefusal(
  method: string | undefined,
  contentType: string | undefined,
  origin: string | undefined,
  allowed: string[],
): string | null {
  if (origin !== undefined && !allowed.includes(origin)) return `origin not allowed: ${origin}`;
  if (method === 'POST') {
    const media = (contentType ?? '').split(';')[0].trim().toLowerCase();
    if (media !== 'application/json') return `POST content-type is not application/json: ${contentType ?? '<none>'}`;
  }
  return null;
}
