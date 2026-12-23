// Signing in to a connection, against a real local service: the MCP SDK's discovery, registration, PKCE exchange,
// refresh and sign-out, and that a chat (McpManager) sends the same sign-in.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { connectionsHarness } from './helpers/mcp-fakes';
import { fakeMcpService, type FakeService } from './helpers/fake-mcp-service';
import { McpManager } from '../src/main/harness/mcp/mcp-manager';
import { assertWebSignInPage, storedAuthProvider } from '../src/main/harness/mcp/mcp-oauth';

let services: FakeService[] = [];
const start = async (...args: Parameters<typeof fakeMcpService>) => { const s = await fakeMcpService(...args); services.push(s); return s; };
afterEach(async () => { await Promise.all(services.map((s) => s.close())); services = []; });

async function setUp() {
  const service = await start();
  const opened: string[] = [];
  const h = connectionsHarness({ openExternal: async (url) => { opened.push(url); } });
  const { id } = await h.connections.save({ label: 'Calendar', kind: 'web', address: service.url });
  return { service, opened, h, id };
}

async function signIn(t: Awaited<ReturnType<typeof setUp>>) {
  await t.h.connections.signIn(t.id);
  expect(t.h.connections.signInStatus()).toEqual({ state: 'waiting', id: t.id });
  expect(await t.service.approve(t.opened.at(-1)!)).toBe(200);
  await vi.waitFor(() => expect(t.h.connections.signInStatus()).toEqual({ state: 'idle' }));
}

describe('connection sign-in', () => {
  it('asks for sign-in, signs in with PKCE, then connects and lists the tools', async () => {
    const t = await setUp();
    expect(await t.h.connections.check(t.id)).toEqual({ state: 'needs-sign-in', tools: [] });
    await signIn(t);
    expect(new URL(t.opened[0]).searchParams.get('code_challenge_method')).toBe('S256');
    expect(await t.h.connections.check(t.id)).toEqual({ state: 'connected', tools: [{ name: 'forecast', description: 'Next week' }] });
    // Tokens are in the key store only; neither the synced file nor the screen ever holds one.
    expect(t.h.file()).not.toMatch(/access-|refresh-/);
    const list = t.h.connections.list(true);
    expect(list.connections[0].signedIn).toBe(true);
    expect(JSON.stringify(list)).not.toMatch(/access-|refresh-|ref-\d/);
  });

  it('a chat uses the sign-in, and a failed connection held by an open chat is retried after signing in', async () => {
    const t = await setUp();
    const manager = new McpManager({ registry: t.h.registry, connectionFactory: (s) => t.h.connections.connectionFor(s) });
    const before = await manager.acquire('chat-1');
    expect(before.servers).toEqual([]);
    await signIn(t);
    const after = await manager.acquire('chat-2');
    expect(after.servers.map((s) => s.tools.map((x) => x.name))).toEqual([['forecast']]);
    await before.release();
    await after.release();
  });

  it('renews an expired sign-in by itself, and asks again when the service has ended it', async () => {
    const t = await setUp();
    await signIn(t);
    t.service.expireAccess();
    expect((await t.h.connections.check(t.id)).state).toBe('connected');
    expect(t.service.seen.at(-1)).toBe('Bearer access-2');
    t.service.revokeAll();
    expect((await t.h.connections.check(t.id)).state).toBe('needs-sign-in');
    expect(t.opened).toHaveLength(1); // a background check never opens the browser
  });

  it('sign out forgets the tokens', async () => {
    const t = await setUp();
    await signIn(t);
    await t.h.connections.signOut(t.id);
    expect(t.h.stored.size).toBe(0);
    expect(t.h.connections.list(true).connections[0].signedIn).toBe(false);
    expect((await t.h.connections.check(t.id)).state).toBe('needs-sign-in');
  });

  it('never sends a sign-in to another address, even one hand-written into the file', async () => {
    const t = await setUp();
    await signIn(t);
    const other = await start();
    const data = t.h.files.get('mcp.json') as { servers: Array<{ transport: { url: string } }> };
    data.servers[0].transport.url = other.url;
    expect((await t.h.connections.check(t.id)).state).toBe('needs-sign-in');
    expect(other.seen.filter((h) => h !== '')).toEqual([]);
  });

  it('ignores a return without this round\'s state, and Cancel closes the listener', async () => {
    const t = await setUp();
    await t.h.connections.signIn(t.id);
    const redirect = new URL(t.opened[0]).searchParams.get('redirect_uri')!;
    const forged = await fetch(`${redirect}?code=x&state=wrong`);
    expect(forged.status).toBe(404);
    expect(t.h.connections.signInStatus().state).toBe('waiting');
    expect(t.h.connections.cancelSignIn()).toBe(true);
    expect(t.h.connections.signInStatus()).toEqual({ state: 'idle' });
    await expect(fetch(`${redirect}?code=x`)).rejects.toThrow();
  });

  it('asked again while waiting, opens the same sign-in page', async () => {
    const t = await setUp();
    await t.h.connections.signIn(t.id);
    await t.h.connections.signIn(t.id);
    expect(t.opened).toEqual([t.opened[0], t.opened[0]]);
    t.h.connections.dispose();
  });

  it('says a service wants a key when it offers no sign-in, or refused the saved one', async () => {
    const service = await start({ auth: 'key', key: 'right' });
    const h = connectionsHarness();
    const { id } = await h.connections.save({ label: 'Keyed', kind: 'web', address: service.url });
    expect(await h.connections.check(id)).toMatchObject({ state: 'failed', message: expect.stringContaining('asks for a key') });
    await h.connections.save({ id, label: 'Keyed', kind: 'web', address: service.url, key: 'wrong' });
    expect(await h.connections.check(id)).toMatchObject({ state: 'failed', message: expect.stringContaining("didn't accept the saved key") });
    await h.connections.save({ id, label: 'Keyed', kind: 'web', address: service.url, key: 'right' });
    expect((await h.connections.check(id)).state).toBe('connected');
  });

  it('is waiting as soon as Sign in is pressed, and Cancel before the browser opens stops it', async () => {
    const t = await setUp();
    const starting = t.h.connections.signIn(t.id);
    expect(t.h.connections.signInStatus()).toEqual({ state: 'waiting', id: t.id });
    expect(t.h.connections.cancelSignIn()).toBe(true);
    await starting;
    expect(t.opened).toEqual([]);
    expect(t.h.connections.signInStatus()).toEqual({ state: 'idle' });
  });

  it('offers sign-in when the service names its sign-in details only in the refusal', async () => {
    const service = await start({ hidden: true });
    const h = connectionsHarness();
    const { id } = await h.connections.save({ label: 'Hidden', kind: 'web', address: service.url });
    expect(await h.connections.check(id)).toEqual({ state: 'needs-sign-in', tools: [] });
  });

  it('a failed renewal does not erase tokens another connection has just renewed', async () => {
    const { registry: _r, connections: _c, stored } = connectionsHarness();
    const secrets = { set: async (v: string, ref?: string) => { stored.set(ref!, v); return ref!; },
      get: async (r: string) => stored.get(r) ?? null, delete: async () => {}, has: () => true };
    const saved = (token: string) => JSON.stringify({ serverUrl: 'https://a.example/mcp', client: { client_id: 'c' },
      tokens: { access_token: 'x', token_type: 'Bearer', refresh_token: token } });
    stored.set('r', saved('first'));
    const provider = storedAuthProvider(secrets, 'r', 'https://a.example/mcp');
    await provider.tokens();
    stored.set('r', saved('second'));
    await provider.invalidateCredentials!('tokens');
    expect((await provider.tokens())?.refresh_token).toBe('second');
    await provider.invalidateCredentials!('tokens');
    expect(await provider.tokens()).toBeUndefined();
  });

  it('only ever opens a web page for sign-in', () => {
    expect(() => assertWebSignInPage(new URL('https://a.example/authorize'))).not.toThrow();
    for (const bad of ['file:///etc/passwd', 'vscode://x', 'http://evil.example/authorize']) {
      expect(() => assertWebSignInPage(new URL(bad))).toThrow();
    }
  });
});
