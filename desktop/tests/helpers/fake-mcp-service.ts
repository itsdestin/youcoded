// A local stand-in for a tool service: the MCP endpoint (Streamable HTTP, JSON answers), its sign-in discovery,
// client registration and token endpoint. Real sockets, so the real MCP SDK runs against it.
import http from 'node:http';
import { createHash } from 'node:crypto';

export interface FakeService {
  url: string;
  origin: string;
  /** Authorization headers the endpoint saw. */
  seen: string[];
  /** Make the current access token stop working (a refresh still does). */
  expireAccess(): void;
  revokeAll(): void;
  /** What the person's browser does with a sign-in page: approve, and come back. */
  approve(page: string): Promise<number>;
  close(): Promise<void>;
}

export async function fakeMcpService(opts: { auth?: 'oauth' | 'key' | 'none'; key?: string; hidden?: boolean } = {}): Promise<FakeService> {
  const mode = opts.auth ?? 'oauth';
  const seen: string[] = [];
  let access = 0;
  let accessValid = '';
  let refreshValid = '';
  const codes = new Map<string, { challenge: string; redirect: string }>();
  let origin = '';
  const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (mode === 'oauth') {
        // `hidden`: the sign-in details are named only by the refused request's header.
        const resourcePath = opts.hidden ? '/sign-in-details' : '/.well-known/oauth-protected-resource';
        if (url.pathname.startsWith(resourcePath)) {
          return json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [opts.hidden ? `${origin}/auth` : origin] });
        }
        if (url.pathname.startsWith('/.well-known/oauth-authorization-server') && url.pathname.endsWith('/auth') === !!opts.hidden) {
          return json(res, 200, {
            issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
          });
        }
        if (url.pathname === '/register') return json(res, 201, { ...JSON.parse(body), client_id: 'client-1' });
        if (url.pathname === '/token') {
          const p = new URLSearchParams(body);
          if (p.get('grant_type') === 'authorization_code') {
            const asked = codes.get(p.get('code') ?? '');
            const proof = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
            if (!asked || proof !== asked.challenge || p.get('redirect_uri') !== asked.redirect) return json(res, 400, { error: 'invalid_grant' });
          } else if (p.get('refresh_token') !== refreshValid || !refreshValid) {
            return json(res, 400, { error: 'invalid_grant' });
          }
          accessValid = `access-${++access}`;
          refreshValid = `refresh-${access}`;
          return json(res, 200, { access_token: accessValid, refresh_token: refreshValid, token_type: 'Bearer', expires_in: 3600 });
        }
      }
      if (url.pathname !== '/mcp') return json(res, 404, { error: 'not_found' });
      const header = req.headers.authorization ?? '';
      seen.push(header);
      const allowed = mode === 'none' || (mode === 'key' ? header === `Bearer ${opts.key}` : !!accessValid && header === `Bearer ${accessValid}`);
      if (!allowed) {
        return json(res, 401, { error: 'unauthorized' }, mode === 'oauth'
          ? { 'www-authenticate': `Bearer resource_metadata="${origin}${opts.hidden ? '/sign-in-details' : '/.well-known/oauth-protected-resource'}"` } : {});
      }
      if (req.method !== 'POST') return json(res, 405, {});
      const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
      if (message.id === undefined) { res.writeHead(202); return res.end(); }
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
        : message.method === 'tools/list'
          ? { tools: [{ name: 'forecast', description: 'Next week', inputSchema: { type: 'object' } }] }
          : {};
      return json(res, 200, { jsonrpc: '2.0', id: message.id, result });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url: `${origin}/mcp`,
    origin,
    seen,
    expireAccess: () => { accessValid = ''; },
    revokeAll: () => { accessValid = ''; refreshValid = ''; },
    approve: async (page) => {
      const asked = new URL(page);
      const code = `code-${codes.size + 1}`;
      const redirect = asked.searchParams.get('redirect_uri')!;
      codes.set(code, { challenge: asked.searchParams.get('code_challenge')!, redirect });
      const back = await fetch(`${redirect}?code=${code}&state=${asked.searchParams.get('state')}`);
      await back.text();
      return back.status;
    },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
