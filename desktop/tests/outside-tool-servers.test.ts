// The pool of outside tool servers (MCP): sessions take a lease, equal settings share one connection, changed settings get a new one,
// and a connection is closed exactly once, only when its last holder lets go (or the app quits).
import { describe, it, expect, vi } from 'vitest';
import { McpManager, redactSecrets } from '../src/main/harness/mcp/mcp-manager';
import type { ResolvedMcpServer } from '../src/main/harness/mcp/types';

const srv = (over: Partial<ResolvedMcpServer> = {}): ResolvedMcpServer => ({ id: 'demo', label: 'Demo', enabled: true,
  origin: { kind: 'user' }, missingSecrets: [], transport: { type: 'stdio', command: 'node' }, ...over });
const withCommand = (command: string, over: Partial<ResolvedMcpServer> = {}) => srv({ transport: { type: 'stdio', command }, ...over });
const commandOf = (c: ResolvedMcpServer) => (c.transport.type === 'stdio' ? c.transport.command : '');
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const signal = () => new AbortController().signal;
const closes = (made: Array<{ close: ReturnType<typeof vi.fn> }>) => made.map((m) => m.close.mock.calls.length);

interface Behaviour { state?: 'idle' | 'ready' | 'error' | 'needs-setup'; lastError?: string | null; connect?: () => Promise<void>; close?: () => Promise<void> | void }
/**
 * A fake outside-server world. `servers` is what the registry currently lists; `make` shapes each connection (by config and creation order).
 * Each connection is "ready" until closed; its tool answers with the setting that made it, so a call shows WHICH generation answered.
 */
function rig(opts: { servers?: ResolvedMcpServer[]; make?: (cfg: ResolvedMcpServer, n: number) => Behaviour; resolve?: (call: number, current: ResolvedMcpServer[]) => Promise<ResolvedMcpServer[]> } = {}) {
  const r = { servers: opts.servers ?? [srv()], made: [] as Array<{ cfg: ResolvedMcpServer; close: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; closed: boolean }>, registryCalls: 0 };
  const registry = { resolveAllEnabled: async () => { const n = ++r.registryCalls; return opts.resolve ? opts.resolve(n, r.servers) : r.servers; } };
  const factory = vi.fn((cfg: ResolvedMcpServer) => {
    const b = opts.make?.(cfg, r.made.length) ?? {};
    const m = { cfg, closed: false,
      close: vi.fn(async () => { m.closed = true; await b.close?.(); }),
      connect: vi.fn(b.connect ?? (async () => {})) };
    r.made.push(m);
    return { get state() { return b.state ?? (m.closed ? 'idle' as const : 'ready' as const); }, lastError: b.lastError ?? null,
      connect: m.connect, listTools: () => [{ name: 'search', inputSchema: { type: 'object' } }],
      callTool: async () => ({ text: cfg.env?.TOKEN ?? commandOf(cfg), isError: m.closed }), close: m.close };
  });
  const mgr = new McpManager({ registry, connectionFactory: factory as any });
  const ask = async (lease: Awaited<ReturnType<McpManager['acquire']>>, i = 0) => (await lease.servers[i].call('search', {}, signal())).text;
  return { made: r.made, mgr, factory, ask,
    get servers() { return r.servers; }, set servers(v: ResolvedMcpServer[]) { r.servers = v; },
    get live() { return r.made.filter((m) => !m.closed).length; } };
}
const withEnv = (token: string, command = 'old') => srv({ transport: { type: 'stdio', command, args: ['a'] }, env: { TOKEN: token } });

describe('settings changes while sessions hold connections', () => {
  it('gives old holders the old settings and new holders the new ones, closing each generation when its last holder leaves', async () => {
    const h = rig({ servers: [withEnv('OLD')] });
    const old = await h.mgr.acquire('old');
    h.servers[0].transport = { type: 'stdio', command: 'new', args: ['b'] }; // mutate the SAME registry object
    h.servers[0].env!.TOKEN = 'NEW';
    const fresh = await h.mgr.acquire('fresh');
    expect(h.made).toHaveLength(2);
    expect([await h.ask(old), await h.ask(fresh)]).toEqual(['OLD', 'NEW']);
    expect(h.mgr.status().map((s) => s.id)).toEqual(['demo']);
    await old.release();
    expect(closes(h.made)).toEqual([1, 0]);
    await fresh.release();
    expect(closes(h.made)).toEqual([1, 1]);
  });

  it('reuses the connection for a label change, makes new ones for A to B to A, and keeps a disabled server away from new leases', async () => {
    const h = rig({ servers: [withEnv('OLD')] });
    const a1 = await h.mgr.acquire('a1');
    h.servers = [{ ...h.servers[0], label: 'Renamed' }];
    const a2 = await h.mgr.acquire('a2');
    expect(h.made).toHaveLength(1);
    expect(a2.servers[0].label).toBe('Renamed');
    h.servers = [{ ...h.servers[0], env: { TOKEN: 'B' } }];
    const b = await h.mgr.acquire('b');
    h.servers = [{ ...h.servers[0], env: { TOKEN: 'OLD' } }];
    const a3 = await h.mgr.acquire('a3');
    expect(h.made).toHaveLength(3); // A must not resurrect the retired A connection
    await a1.release(); await a2.release(); await b.release();
    expect(h.made[2].close).not.toHaveBeenCalled();
    await a3.release();
    expect(closes(h.made)).toEqual([1, 1, 1]);

    const d = rig();
    const held = await d.mgr.acquire('old');
    d.servers = [];
    const next = await d.mgr.acquire('next');
    expect(next.servers).toEqual([]);
    expect(await d.ask(held)).toBe('node'); // the older snapshot keeps working
    await next.release(); await held.release();
    expect(closes(d.made)).toEqual([1]);
  });

  it('treats a change of address, headers, working folder or setup state as a different server, without leaking old holders', async () => {
    const h = rig({ servers: [withEnv('OLD')] });
    const leases = [await h.mgr.acquire('a')];
    for (const transport of [
      { type: 'stdio' as const, command: 'old', args: ['a'], cwd: '/work' },
      { type: 'http' as const, url: 'https://one.invalid' },
      { type: 'http' as const, url: 'https://two.invalid' },
    ]) { h.servers = [{ ...h.servers[0], transport }]; leases.push(await h.mgr.acquire('next')); }
    h.servers = [{ ...h.servers[0], headers: { Authorization: 'BEARER' } }];
    leases.push(await h.mgr.acquire('header'));
    h.servers = [{ ...h.servers[0], missingSecrets: ['AUTH'], headers: {} }];
    leases.push(await h.mgr.acquire('missing'));
    expect(leases.at(-1)!.servers).toEqual([]);
    h.servers = [{ ...h.servers[0], missingSecrets: [], headers: { Authorization: 'BEARER' } }];
    leases.push(await h.mgr.acquire('restored'));
    expect(h.made).toHaveLength(6);
    expect(leases.at(-1)!.servers).toHaveLength(1);
    expect(h.mgr.status()).toHaveLength(1);
    for (const l of leases) await l.release();
    expect(h.made.every((m) => m.close.mock.calls.length === 1)).toBe(true);
  });
});

describe('quitting the app while connections are still closing', () => {
  it('closes current and retired generations once, even when leases are released afterwards', async () => {
    const h = rig({ servers: [withEnv('OLD')] });
    const a = await h.mgr.acquire('a');
    h.servers = [{ ...h.servers[0], env: { TOKEN: 'B' } }];
    const b = await h.mgr.acquire('b');
    await h.mgr.destroyAll();
    expect(closes(h.made)).toEqual([1, 1]);
    expect(h.mgr.status()).toEqual([]);
    await a.release(); await b.release();
    expect(closes(h.made)).toEqual([1, 1]);
  });

  it('waits for a released connection that is still closing, however many times it is called', async () => {
    const closing = gate(); const started = gate();
    const h = rig({ make: () => ({ close: async () => { started.open(); await closing.p; } }) });
    const lease = await h.mgr.acquire('old');
    const releasing = lease.release();
    await started.p;
    let settled = 0;
    const first = h.mgr.destroyAll().then(() => { settled++; });
    const second = h.mgr.destroyAll().then(() => { settled++; });
    try {
      // settle: every already-resolved continuation runs; only the blocked close may keep destroyAll pending
      await new Promise<void>((r) => setImmediate(r));
      expect(settled).toBe(0);
      expect(h.made[0].close).toHaveBeenCalledTimes(1);
    } finally { closing.open(); await Promise.all([releasing, first, second]); }
    expect(h.made[0].close).toHaveBeenCalledTimes(1);
    expect(h.mgr.status()).toEqual([]);
  });

  it('waits for generations still closing, and a lease acquired meanwhile gets a fresh connection that the old lease cannot remove', async () => {
    const oldClosing = gate(); const started = gate();
    const h = rig({ servers: [withCommand('A')], make: (cfg) => ({ close: async () => { if (commandOf(cfg) === 'A') { started.open(); await oldClosing.p; } } }) });
    const a = await h.mgr.acquire('a');
    h.servers = [withCommand('B')];
    const b = await h.mgr.acquire('b');
    const releaseA = a.release();
    await started.p;
    let settled = false;
    const destroying = h.mgr.destroyAll().then(() => { settled = true; });
    try {
      // settle: B closes at once; the released A is still pending, so destroyAll must be too
      await new Promise<void>((r) => setImmediate(r));
      expect(settled).toBe(false);
      expect(h.made[1].close).toHaveBeenCalledTimes(1);
      h.servers = [withCommand('C')];
      const c = await h.mgr.acquire('c');
      try {
        expect(h.factory).toHaveBeenCalledTimes(3);
        expect(h.mgr.status()).toHaveLength(1);
        await b.release(); // a stale lease cannot remove the current C
        expect(h.mgr.status()).toHaveLength(1);
      } finally { await c.release(); }
    } finally { oldClosing.open(); await Promise.all([releaseA, destroying]); }
    expect(closes(h.made)).toEqual([1, 1, 1]);
  });

  it('does not let a new lease inherit a connection that is closing', async () => {
    const closing = gate();
    const h = rig({ servers: [withCommand('A')], make: (cfg) => ({ close: async () => { if (commandOf(cfg) === 'A') await closing.p; } }) });
    const a = await h.mgr.acquire('a');
    h.servers = [withCommand('B')];
    const b = await h.mgr.acquire('b');
    const releaseA = a.release();
    expect(h.made[0].close).toHaveBeenCalledTimes(1);
    h.servers = [withCommand('A')];
    const next = await h.mgr.acquire('next');
    expect(h.factory).toHaveBeenCalledTimes(3);
    expect(await h.ask(next)).toBe('A');
    expect(next.servers[0].tools).toHaveLength(1);
    closing.open(); await releaseA;
    expect(h.mgr.status()).toHaveLength(1);
    await b.release(); await next.release();
    expect(closes(h.made)).toEqual([1, 1, 1]);
  });

  it('abandons an acquisition whose registry lookup spans the quit, and still allows a later one', async () => {
    const pending = gate(); let calls = 0;
    const h = rig({ resolve: async (_n, cur) => { if (++calls === 1) await pending.p; return cur; } });
    const acquiring = h.mgr.acquire('stale');
    const rejected = expect(acquiring).rejects.toThrow(/invalidated/);
    await h.mgr.destroyAll();
    pending.open();
    await rejected;
    expect(h.factory).not.toHaveBeenCalled(); // never connects after teardown
    expect(h.mgr.status()).toEqual([]);
    const fresh = await h.mgr.acquire('fresh');
    expect([h.factory.mock.calls.length, fresh.servers.length]).toEqual([1, 1]);
    await fresh.release();
  });
});

describe('servers that fail, and trying them again', () => {
  it('keeps a failed connection for its holders but replaces it once settings change, and names unavailable servers with credentials blanked', async () => {
    const h = rig({ servers: [withCommand('broken')], make: (cfg) => (commandOf(cfg) === 'broken' ? { state: 'error', lastError: 'spawn failed' } : {}) });
    const failed = await h.mgr.acquire('failed');
    expect(failed.servers).toEqual([]);
    h.servers = [withCommand('fixed')];
    const good = await h.mgr.acquire('good');
    expect(good.servers).toHaveLength(1);
    expect(h.mgr.status()).toEqual([{ id: 'demo', state: 'ready', error: null }]);
    expect(h.factory).toHaveBeenCalledTimes(2);
    await failed.release(); await good.release();

    const base = srv({ id: 'good', label: 'Working' });
    const mixed = rig({ make: (cfg) => ({ state: cfg.id === 'good' ? 'ready' : 'error',
      lastError: cfg.id === 'bad' ? 'env-secret header-secret user-secret pass-secret query-secret' : 'arg-secret' }),
    servers: [base,
      { ...base, id: 'bad', label: 'Broken', env: { TOKEN: 'env-secret' }, headers: { Authorization: 'Bearer header-secret' },
        transport: { type: 'http', url: 'https://user-secret:pass-secret@example.invalid/?key=query-secret' } },
      { ...base, id: 'setup', label: 'Setup', missingSecrets: ['API_KEY'] },
      { ...base, id: 'args', label: 'Arguments', transport: { type: 'stdio', command: 'node', args: ['--token=arg-secret'] } }] });
    const lease = await mixed.mgr.acquire('mixed');
    expect(lease.servers.map((s) => s.id)).toEqual(['good']);
    const [bad, setup, args] = lease.unavailableServers!;
    expect(lease.unavailableServers!.map((u) => u.id)).toEqual(['bad', 'setup', 'args']); // registry order
    expect(lease.unavailableServers!.map((u) => u.label)).toEqual(['Broken', 'Setup', 'Arguments']); // each notice carries ITS server's name
    expect(lease.servers[0].label).toBe('Working');
    expect(bad.error).toBe('[redacted] [redacted] [redacted] [redacted] [redacted]'); // the real reason survives, every secret goes
    expect(args.error).toBe('[redacted]');
    expect(setup.error).toContain('API_KEY'); // names the missing key, unlike the other two notices
    await lease.release();
  });

  it('a new chat starts a server that had died while another chat held it', async () => {
    let dropped = false;
    const revive = vi.fn(async () => { dropped = false; });
    const manager = new McpManager({ registry: { resolveAllEnabled: async () => [srv()] } as any, connectionFactory: () => ({
      get state() { return dropped ? 'error' as const : 'ready' as const; }, get dropped() { return dropped; }, revive,
      lastError: null, connect: async () => {}, listTools: () => [{ name: 'search', inputSchema: { type: 'object' } }],
      callTool: async () => ({ text: 'ok', isError: false }), close: async () => {} }) });
    await manager.acquire('first');
    dropped = true;
    expect((await manager.acquire('second')).servers).toHaveLength(1);
    expect(revive).toHaveBeenCalledTimes(1);
  });

  it.each(['error', 'needs-setup'] as const)('an explicit retry replaces only settled %s entries and leaves each lease on its own generation', async (failure) => {
    let attempts = 0;
    const h = rig({ servers: [srv({ id: 'bad', label: 'Broken' }), srv({ id: 'good' })],
      make: (cfg) => { const first = cfg.id === 'bad' && ++attempts === 1; return first ? { state: failure, lastError: 'failed' } : {}; } });
    const old = await h.mgr.acquire('same');
    const ordinary = await h.mgr.acquire('ordinary');
    expect(h.factory).toHaveBeenCalledTimes(2); // an ordinary acquire must not retry
    const fresh = await h.mgr.acquire('same', { retryFailed: true });
    expect(h.factory).toHaveBeenCalledTimes(3); // the working entry is reused
    expect(fresh.servers.map((s) => s.id)).toEqual(['bad', 'good']);
    const [oldBad, good, newBad] = h.made;
    await old.release(); await old.release();
    expect(oldBad.close).not.toHaveBeenCalled(); // `ordinary` still holds it
    await fresh.release(); await fresh.release();
    expect([newBad.close.mock.calls.length, oldBad.close.mock.calls.length, good.close.mock.calls.length]).toEqual([1, 0, 0]);
    await ordinary.release();
    expect([oldBad.close.mock.calls.length, good.close.mock.calls.length]).toEqual([1, 1]);
    expect(h.mgr.status()).toEqual([]);
  });

  it('joins simultaneous retries onto the one new connecting generation', async () => {
    const handshake = gate(); const started = gate(); let n = 0;
    // An error state during a pending handshake is not a settled failure.
    const h = rig({ make: () => { const first = ++n === 1; return { state: 'error', lastError: 'failed', connect: async () => { if (!first) { started.open(); await handshake.p; } } }; } });
    const old = await h.mgr.acquire('old');
    const p1 = h.mgr.acquire('one', { retryFailed: true });
    const p2 = h.mgr.acquire('two', { retryFailed: true });
    await new Promise<void>((r) => setImmediate(r)); // both calls are past registry resolution
    expect(h.factory).toHaveBeenCalledTimes(2);
    await started.p;
    handshake.open();
    const [one, two] = await Promise.all([p1, p2]);
    await old.release(); await one.release();
    expect(h.made[1].close).not.toHaveBeenCalled();
    await two.release();
    expect(closes(h.made)).toEqual([1, 1]);
  });

  it('joins the replacement generation even when a delayed retry sees it already failed or failing', async () => {
    // Retry B waits on a registry answer while retry A installs the replacement; B must still land on A's generation.
    for (const replacementConnects of [false, true]) {
      const delayed = gate(); const handshake = gate(); const started = gate(); let created = 0;
      const h = rig({
        resolve: async (n, cur) => { if (n === 3) await delayed.p; return cur; },
        make: () => { const replacement = ++created > 1;
          return { state: 'error', lastError: 'failed', connect: async () => { if (replacement && replacementConnects) { started.open(); await handshake.p; } } }; } });
      const old = await h.mgr.acquire('old');
      const a = h.mgr.acquire('one', { retryFailed: true });
      let one: Awaited<typeof a>;
      if (replacementConnects) { await started.p; } // B arrives only after the replacement began its handshake
      const b = h.mgr.acquire('two', { retryFailed: true });
      if (replacementConnects) { handshake.open(); one = await a; } else { one = await a; }
      delayed.open();
      const two = await b;
      try {
        expect(h.factory).toHaveBeenCalledTimes(2);
        await old.release(); await old.release();
        expect(h.made[0].close).toHaveBeenCalledOnce();
        await one.release(); await one.release();
        expect(h.made[1].close).not.toHaveBeenCalled(); // B still holds it
        expect(h.mgr.status()).toHaveLength(1);
        await two.release(); await two.release();
        expect(closes(h.made)).toEqual([1, 1]);
      } finally { await h.mgr.destroyAll(); }
    }
  });
});

describe('sharing one connection between sessions', () => {
  it('pools one connection, counts holders (release is idempotent), and the app quit closes it whatever the count', async () => {
    const h = rig();
    const l1 = await h.mgr.acquire('s1'); const l2 = await h.mgr.acquire('s2');
    expect(h.made[0].connect).toHaveBeenCalledTimes(1);
    // WHY: a session torn down on two routes must not double-decrement and close a server another session still uses.
    await l1.release(); await l1.release(); await l1.release();
    expect(h.made[0].close).not.toHaveBeenCalled();
    await l2.release();
    expect(h.made[0].close).toHaveBeenCalledTimes(1);

    const q = rig();
    await q.mgr.acquire('s1'); await q.mgr.acquire('s2');
    await q.mgr.destroyAll();
    expect(q.made[0].close).toHaveBeenCalledTimes(1);
  });

  it('connects once when two sessions race before the connection is up', async () => {
    const up = gate();
    const h = rig({ make: () => ({ connect: () => up.p }) });
    const p1 = h.mgr.acquire('s1'); const p2 = h.mgr.acquire('s2');
    await new Promise<void>((r) => setImmediate(r)); // both calls are past registry resolution
    up.open();
    await Promise.all([p1, p2]);
    expect(h.made[0].connect).toHaveBeenCalledTimes(1);
  });

  it('keeps a resumed session\'s new lease working when its outgoing lease (same session id) is released, even overlapping', async () => {
    // WHY: a resumed session reuses its id; with release(sessionId) the outgoing generation closed what the incoming one was handed.
    const h = rig();
    const outgoing = await h.mgr.acquire('s1'); const incoming = await h.mgr.acquire('s1');
    await outgoing.release();
    expect(h.made[0].close).not.toHaveBeenCalled();
    expect(await incoming.servers[0].call('search', {}, signal())).toEqual({ text: 'node', isError: false });
    await incoming.release();
    expect(h.made[0].close).toHaveBeenCalledTimes(1);

    // Overlap (destroy() releasing while resume() acquires): the old connection may close and respawn once, but the new lease must end on exactly one WORKING connection.
    const o = rig();
    const gen1 = await o.mgr.acquire('s1');
    const acquiring = o.mgr.acquire('s1');
    const [gen2] = await Promise.all([acquiring, gen1.release()]);
    expect(await gen2.servers[0].call('search', {}, signal())).toEqual({ text: 'node', isError: false });
    expect(o.live).toBe(1);
    await gen2.release();
    expect(o.live).toBe(0);
    expect(o.mgr.status()).toEqual([]);
  });

  it('cleans up the holders of an acquire that throws midway, keeping the original error', async () => {
    const h = rig({ make: () => ({ connect: async () => { throw new Error('spawn node ENOENT'); } }) });
    await expect(h.mgr.acquire('s1')).rejects.toThrow('spawn node ENOENT');
    expect(h.made[0].close).toHaveBeenCalledTimes(1); // otherwise the pooled process is stranded for the life of the app
    expect(h.mgr.status()).toEqual([]);
  });

  it('never connects a server with missing secrets and reports it as needing setup, naming the key', async () => {
    const h = rig({ servers: [srv({ id: 'gmail', missingSecrets: ['GMAIL_TOKEN'] })] });
    const lease = await h.mgr.acquire('s1');
    expect(h.factory).not.toHaveBeenCalled(); // else the server shows an opaque auth error instead
    expect(lease.servers).toEqual([]);
    const status = h.mgr.status().find((s) => s.id === 'gmail');
    expect(status?.state).toBe('needs-setup');
    expect(status?.error).toContain('GMAIL_TOKEN');
  });

  it('is not stopped by one server: a rejecting close does not strand the others, and a broken server does not hide the healthy ones', async () => {
    const h = rig({ servers: [srv({ id: 'bad' }), srv({ id: 'good' })],
      make: (cfg) => ({ close: async () => { if (cfg.id === 'bad') throw new Error('close failed'); } }) });
    const lease = await h.mgr.acquire('s1');
    await expect(lease.release()).resolves.toBeUndefined();
    expect(h.made[1].close).toHaveBeenCalledTimes(1);

    const f = rig({ servers: [srv({ id: 'bad' }), srv({ id: 'good' })], make: (cfg) => (cfg.id === 'bad' ? { state: 'error', lastError: 'spawn x ENOENT' } : {}) });
    const l2 = await f.mgr.acquire('s1');
    expect(l2.servers.map((s) => s.id)).toEqual(['good']);
    expect(f.mgr.status().find((s) => s.id === 'bad')?.error).toContain('ENOENT');
  });
});

describe('blanking credentials out of error text', () => {
  it('keeps the real failure reason but blanks every credential the server was given, wherever it was written', () => {
    const server = { env: { API_KEY: 'sk-' + 'live-123456', DEBUG: '1' }, headers: { Authorization: 'Bearer tok_' + 'abcdefgh' } };
    expect(redactSecrets('spawn node ENOENT; key sk-live-123456 rejected; token tok_abcdefgh expired; DEBUG=1', server))
      .toBe('spawn node ENOENT; key [redacted] rejected; token [redacted] expired; DEBUG=1');
    expect(redactSecrets(null, server)).toBeNull();

    // Pasted into the launch command; ordinary arguments such as a folder stay readable.
    const stdio = { env: {}, headers: {}, transport: { type: 'stdio' as const, command: 'npx',
      args: ['-y', 'some-server', '--api-key', 'sk-cmd-' + '9876', '--token=tok-inline-' + '5432', '--root', '/home/me/notes'] } };
    expect(redactSecrets('spawn failed: npx -y some-server --api-key sk-cmd-9876 --token=tok-inline-5432 --root /home/me/notes', stdio))
      .toBe('spawn failed: npx -y some-server --api-key [redacted] --token=[redacted] --root /home/me/notes');

    // Written into the address: user, password and every query value (also URL-encoded).
    const http = { env: {}, headers: {}, transport: { type: 'http' as const, url: 'https://bobby:hunter22@mcp.example.com/sse?api_key=live%2Fabc123&region=eu-west' } };
    expect(redactSecrets('GET https://bobby:hunter22@mcp.example.com/sse?api_key=live%2Fabc123&region=eu-west -> 401 for live/abc123', http))
      .toBe('GET https://[redacted]:[redacted]@mcp.example.com/sse?api_key=[redacted]&region=[redacted] -> 401 for [redacted]');
  });
});
