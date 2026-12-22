// Dev only: a dev instance's remote door proxies its page to the Vite dev server.
import http from 'http';
import type { Duplex } from 'stream';

// Only a path starting with exactly one '/' (and no backslash) is accepted: '//host' or '/\\host' would override
// the host in new URL(path, base), so the target must stay Vite's own origin.
export function isSafeProxyPath(path: string | undefined): path is string {
  return typeof path === 'string' && path.startsWith('/') && path[1] !== '/' && path[1] !== '\\';
}

/** The request supplies only the path, never the host. */
function viteTarget(viteUrl: string, path: string, method: string | undefined, headers: http.IncomingHttpHeaders): http.RequestOptions {
  const base = new URL(viteUrl);
  return { protocol: base.protocol, hostname: base.hostname, port: base.port, path, method, headers };
}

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
    if (!isSafeProxyPath(req.url)) { socket.destroy(); return; }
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
