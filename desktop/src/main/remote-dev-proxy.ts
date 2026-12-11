// remote-dev-proxy.ts — a dev instance's remote door hands its page to the Vite dev server.
//
// Moved out of remote-server.ts unchanged (2026-10-14, Android clean rebuild P1) to keep that file inside
// its line budget while it gained local mode. Dev only: a built app serves its own copy of the page.
import http from 'http';
import type { Duplex } from 'stream';

// WHY (CodeQL #34, request forgery): new URL(path, base) lets the path override the host — '//evil.com/x' and
// '/\\evil.com' (WHATWG treats backslash as slash) both resolve to evil.com, which would turn this dev door into a
// proxy to any host. Only a path that starts with exactly one '/' is accepted, so the target is always Vite's own origin.
export function isSafeProxyPath(path: string | undefined): path is string {
  return typeof path === 'string' && path.startsWith('/') && path[1] !== '/' && path[1] !== '\\';
}

/** Request options aimed at Vite's own host and port; the incoming request supplies only the path. WHY: the host can
 *  then never come from the request at all, whatever the path looks like (and CodeQL can see that). */
function viteTarget(viteUrl: string, path: string, method: string | undefined, headers: http.IncomingHttpHeaders): http.RequestOptions {
  const base = new URL(viteUrl);
  return { protocol: base.protocol, hostname: base.hostname, port: base.port, path, method, headers };
}

/** One HTTP request, passed through to Vite; a dead dev server answers 502, an unsafe path 400. */
export function proxyHttpToVite(req: http.IncomingMessage, res: http.ServerResponse, viteUrl: string): void {
  if (!isSafeProxyPath(req.url)) {
    res.writeHead(400);
    res.end('Bad request path');
    return;
  }
  const proxyReq = http.request(viteTarget(viteUrl, req.url, req.method, req.headers), (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
    proxyRes.pipe(res);
  });
  proxyReq.on('error', () => {
    res.writeHead(502);
    res.end('Vite dev server not available');
  });
  req.pipe(proxyReq);
}

/** WebSocket upgrades other than the door's own /ws go to Vite, for hot reload. */
export function proxyUpgradesToVite(server: http.Server, viteDevUrl: string): void {
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, _head: Buffer) => {
    if (req.url === '/ws') return; // handled by the door's WebSocketServer
    if (!isSafeProxyPath(req.url)) { socket.destroy(); return; } // WHY: same host-override guard as above
    // WebSocket upgrade is an HTTP request with an Upgrade header
    const proxyReq = http.request(viteTarget(viteDevUrl, req.url, 'GET', req.headers));
    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\n` +
        Object.entries(proxyRes.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') +
        '\r\n\r\n'
      );
      if (proxyHead.length) socket.write(proxyHead);
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
    });
    proxyReq.on('error', () => socket.destroy());
    proxyReq.end();
  });
}
