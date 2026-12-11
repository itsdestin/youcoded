// wall-protocol.ts — the `ycwall:` address scheme (pages sharing task 18, design 4.2), beside Office's `office:`.
//
// WHY standard + secure: "standard" makes the host part of the address the document's own origin (the token), so the
// browser's own same-origin rules keep two documents apart; "secure" lets a document use the APIs that need a secure
// context. No `bypassCSP`, no `corsEnabled`, no service workers: the document gets only what its own headers allow.
import { protocol } from 'electron';
import { WALL_SCHEME, type WallRegistry } from './wall-registry';

/** Handed to protocol.registerSchemesAsPrivileged in main.ts (must happen before the app is ready). */
export const WALL_SCHEME_PRIVILEGES = { scheme: WALL_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } } as const;

/** The token is the host name (lowercased by the scheme's parsing), the document is the whole site at "/". */
export function wallRequestHandler(registry: Pick<WallRegistry, 'serve'>): (req: Request) => Response {
  return (req) => {
    let token = '', path = '/';
    try {
      const u = new URL(req.url);
      token = u.hostname;
      // A query string or fragment-less variant is not the document either; only the bare address is.
      path = u.pathname + u.search;
    } catch { /* benign: a malformed address answers the same miss as an unknown token (token stays empty) */ }
    // WHY GET only: nothing else makes sense for a document, and a probe with another method learns nothing.
    const served = req.method === 'GET' || req.method === 'HEAD' ? registry.serve(token, path) : registry.serve('', '/x');
    // WHY the cast: a Buffer is a valid body at run time; the DOM typings just do not list it.
    return new Response(req.method === 'HEAD' ? null : (served.body as unknown as BodyInit), { status: served.status, headers: served.headers });
  };
}

export function registerWallProtocol(registry: WallRegistry): void {
  protocol.handle(WALL_SCHEME, wallRequestHandler(registry));
}
