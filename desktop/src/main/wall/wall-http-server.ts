// wall-http-server.ts — the walled-off address for a phone's browser and the Android app (pages sharing task 20, design 4.2).
//
// WHAT: a second, tiny http listener on its OWN port, so its documents have a different origin from the app's page. It
// answers exactly one shape, GET /w/<32 hex>, from the same registry the computer's `ycwall:` scheme uses, with the same
// per-kind headers (CSP with `sandbox`, nosniff, no referrer, no store). Every other request, and every token that is
// unknown, closed, expired, someone else's or from another device, gets the same 404, header for header.
//
// WHY a second port and not a path on the app's own listener (spike S3): on the same origin a walled page could navigate
// itself to the app's own addresses; on another port it is a different origin, and the app page's policy (sent as a header
// by remote-server.ts) names this origin as the only one it frames.
//
// WHY the token alone is an acceptable credential here: the browser's frame request cannot carry the app's sign-in cookie
// across origins, so the token has to be enough. It is 128 random bits, minted per open, travels only inside the
// encrypted Tailscale link (or the phone's own loopback), is never logged, is revoked when the frame closes or the phone's
// connection drops, and is BOUND to the address of the device that opened it: another device on the tailnet that learned
// the token still gets the 404. The listener binds the same private address as the main one and exists only while it does.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WallRegistry } from './wall-registry';

/** Wall port = the app's port + this. Fixed (not "whatever is free") so a Tailscale rule can name it and the page's policy,
 *  which is cached for a week, can name it too. A dev instance's port offset carries over because it shifts the base. */
export const WALL_PORT_OFFSET = 1000;
export const wallPortFor = (appPort: number): number => appPort + WALL_PORT_OFFSET;

/** WHY false (task 20): the Android transport is built (loopback port + router exemption + token-gated bridge, all unit tested) but has NOT been
 *  run in a real WebView: the emulator here is x86_64 and the bundled programs are arm64, so the phone's backend cannot start there. Until it is
 *  proven on a device, the Android app keeps `capabilities.wall` false and does not even bind the listener; pages from other people then show the
 *  standard "can't be opened safely" notice instead of opening in the in-page frame. Flip to true after a device run. */
export const ANDROID_WALL_PROVEN = false;

const PATH = /^\/w\/([0-9a-f]{32})$/;

export interface WallHttpServer {
  start(opts: { bindAddress: string; port: number }): Promise<number>;
  stop(): void;
  port(): number | null;
}

export function createWallHttpServer(registry: Pick<WallRegistry, 'serve'>): WallHttpServer {
  let server: http.Server | null = null;
  let bound: number | null = null;

  const handler: http.RequestListener = (req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '';
    const m = method === 'GET' || method === 'HEAD' ? PATH.exec(url) : null; // a query string or any other path is a miss
    // A miss asks the registry for a token that cannot exist so the answer is built by the same code as every other 404.
    const served = m
      ? registry.serve(m[1], '/', { ownerPrefix: 'client:', peer: req.socket.remoteAddress ?? '' })
      : registry.serve('', '/x');
    res.writeHead(served.status, { ...served.headers, 'Content-Length': String(Buffer.byteLength(served.body)) });
    res.end(method === 'HEAD' ? undefined : served.body);
  };

  return {
    start({ bindAddress, port }) {
      return new Promise<number>((resolve, reject) => {
        const s = http.createServer(handler);
        s.keepAliveTimeout = 5_000;
        s.headersTimeout = 10_000;
        s.once('error', reject);
        s.listen(port, bindAddress, () => {
          s.removeListener('error', reject);
          s.on('error', () => { /* benign: a late socket error must not become an unhandled event */ });
          server = s; bound = (s.address() as AddressInfo).port; resolve(bound);
        });
      });
    },
    stop() { const s = server; server = null; bound = null; if (s) { s.close(); s.closeAllConnections?.(); } },
    port: () => bound,
  };
}
