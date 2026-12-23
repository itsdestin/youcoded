import { describe, it, expect, vi } from 'vitest';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { createConnection } from '../src/main/harness/mcp/mcp-client';

const server = {
  id: 'demo', label: 'Demo', enabled: true,
  transport: { type: 'stdio' as const, command: 'node', args: ['server.js'] },
  origin: { kind: 'user' as const }, missingSecrets: [] as string[],
};

function fakeClient(over: Partial<any> = {}) {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue({ tools: [
      { name: 'search', description: 'Search things', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
    ]}),
    callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'hello' }] }),
    close: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

describe('McpConnection', () => {
  // A crashed server stayed 'ready' and answered "Not connected" in every chat until the app restarted.
  it('a server that dies is started again, once, before the next call', async () => {
    const clients: any[] = [];
    const conn = createConnection(server, { clientFactory: () => { const c = fakeClient(); clients.push(c); return c as any; } });
    await conn.connect();
    clients[0].onclose();
    expect(conn.state).toBe('error');
    expect(conn.lastError).toContain('Demo stopped');
    const signal = new AbortController().signal;
    const both = await Promise.all([conn.callTool('search', {}, signal), conn.callTool('search', {}, signal)]);
    expect(both.map((r) => r.text)).toEqual(['hello', 'hello']);
    expect(clients).toHaveLength(2);
    expect(clients[0].callTool).not.toHaveBeenCalled();
    expect(conn.state).toBe('ready');
  });

  it('Stop works while the dead server is still being started again', async () => {
    const clients: any[] = [];
    const conn = createConnection(server, { clientFactory: () => {
      const c = fakeClient(clients.length ? { connect: vi.fn(() => new Promise<void>(() => {})) } : {});
      clients.push(c); return c as any;
    } });
    await conn.connect();
    clients[0].onclose();
    const stop = new AbortController();
    const call = conn.callTool('search', {}, stop.signal);
    stop.abort();
    const r = await call;
    expect(r.isError).toBe(true);
    expect(r.text).toContain('cancelled');
  }, 3_000);

  it('a server that will not come back says so and is not started on every later call', async () => {
    const clients: any[] = [];
    const conn = createConnection(server, { clientFactory: () => {
      const c = fakeClient(clients.length ? { connect: vi.fn().mockRejectedValue(new Error('spawn ENOENT')) } : {});
      clients.push(c); return c as any;
    } });
    await conn.connect();
    clients[0].onclose();
    const signal = new AbortController().signal;
    expect((await conn.callTool('search', {}, signal)).isError).toBe(true);
    expect((await conn.callTool('search', {}, signal)).isError).toBe(true);
    expect(clients).toHaveLength(2);
  });

  it('closing a connection ourselves is not taken for a crash', async () => {
    const client: any = fakeClient();
    client.close = vi.fn(async () => { client.onclose?.(); });
    const conn = createConnection(server, { clientFactory: () => client });
    await conn.connect();
    await conn.close();
    expect(conn.state).toBe('idle');
  });

  it('lists the server tools after connecting', async () => {
    const conn = createConnection(server, { clientFactory: () => fakeClient() as any });
    await conn.connect();
    expect(conn.state).toBe('ready');
    expect(conn.listTools().map(t => t.name)).toEqual(['search']);
  });

  it('flattens text content parts into one result string', async () => {
    const client = fakeClient({ callTool: vi.fn().mockResolvedValue({ content: [
      { type: 'text', text: 'line one' }, { type: 'text', text: 'line two' },
    ]}) });
    const conn = createConnection(server, { clientFactory: () => client as any });
    await conn.connect();
    const r = await conn.callTool('search', { q: 'x' }, new AbortController().signal);
    expect(r).toEqual({ text: 'line one\nline two', isError: false });
  });

  it('describes a non-text content part rather than dropping it silently', async () => {
    const client = fakeClient({ callTool: vi.fn().mockResolvedValue({ content: [
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ]}) });
    const conn = createConnection(server, { clientFactory: () => client as any });
    await conn.connect();
    const r = await conn.callTool('shot', {}, new AbortController().signal);
    expect(r.text).toContain('image/png');
    expect(r.isError).toBe(false);
  });

  it('surfaces the REAL connect failure, never a guessed cause', async () => {
    const client = fakeClient({ connect: vi.fn().mockRejectedValue(new Error('spawn npx ENOENT')) });
    const conn = createConnection(server, { clientFactory: () => client as any });
    await conn.connect();
    expect(conn.state).toBe('error');
    expect(conn.lastError).toContain('spawn npx ENOENT');
  });

  it('a close() while connect() is still loading its code wins: no server program is started', async () => {
    const factory = vi.fn(() => fakeClient() as any);
    const conn = createConnection(server, { clientFactory: factory });
    const connecting = conn.connect();
    await conn.close();
    await connecting;
    expect(factory).not.toHaveBeenCalled();
    expect(conn.state).toBe('idle');
  });

  it('reports needs-setup when the server demands auth', async () => {
    const err = new Error('Unauthorized'); err.name = 'UnauthorizedError';
    const client = fakeClient({ connect: vi.fn().mockRejectedValue(err) });
    const conn = createConnection(
      { ...server, transport: { type: 'http', url: 'https://x.test/mcp' } },
      { clientFactory: () => client as any },
    );
    await conn.connect();
    expect(conn.state).toBe('needs-setup');
  });

  it('bounds a hung call so it cannot be mistaken for a stalled model', async () => {
    vi.useFakeTimers();
    const client = fakeClient({ callTool: vi.fn(() => new Promise(() => {})) }); // never settles
    const conn = createConnection(server, { clientFactory: () => client as any, callTimeoutMs: 1000 });
    await conn.connect();
    const p = conn.callTool('search', {}, new AbortController().signal);
    let settled = false;
    p.then(() => { settled = true; });

    // The backstop must never preempt the SDK's own timeout: still pending at exactly callTimeoutMs.
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);

    // This exercises the file's own BACKSTOP timer (the fake never rejects,
    // unlike a real SDK Client honoring `options.timeout`), so the advance
    // must clear callTimeoutMs (1000) PLUS the backstop's grace margin.
    await vi.advanceTimersByTimeAsync(1500);
    const r = await p;
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Demo');       // names the SERVER, so the user knows what hung
    expect(r.text).toContain('1 seconds');       // and the bound it exceeded
    vi.useRealTimers();
  });

  it('abandons an in-flight call when the turn is interrupted', async () => {
    const client = fakeClient({ callTool: vi.fn(() => new Promise(() => {})) });
    const conn = createConnection(server, { clientFactory: () => client as any });
    await conn.connect();
    const ac = new AbortController();
    const p = conn.callTool('search', {}, ac.signal);
    ac.abort();
    const r = await p;
    expect(r.isError).toBe(true);
    // Pin CANCELLATION specifically — any rejection would satisfy isError
    // alone; the text must identify this as an abort, not a generic failure.
    expect(r.text).toContain('cancelled');
    expect(r.text).toContain('search');
  });

  it('forwards the abort signal and the call timeout to the SDK request options', async () => {
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const client = fakeClient({ callTool });
    const conn = createConnection(server, { clientFactory: () => client as any, callTimeoutMs: 42_000 });
    await conn.connect();
    const ac = new AbortController();
    await conn.callTool('search', { q: 'x' }, ac.signal);
    // resultSchema stays undefined; the options must carry the signal AND our timeout, or the SDK's 60s default
    // applies with no notifications/cancelled.
    expect(callTool).toHaveBeenCalledWith(
      { name: 'search', arguments: { q: 'x' } },
      undefined,
      { signal: ac.signal, timeout: 42_000 }
    );
  });

  it('translates the SDK\'s own request-timeout error into a message naming the server and bound', async () => {
    const timeoutError = new McpError(ErrorCode.RequestTimeout, 'MCP error -32001: Request timed out');
    const client = fakeClient({ callTool: vi.fn().mockRejectedValue(timeoutError) });
    const conn = createConnection(server, { clientFactory: () => client as any, callTimeoutMs: 5000 });
    await conn.connect();
    const r = await conn.callTool('search', {}, new AbortController().signal);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Demo');   // names the server
    expect(r.text).toContain('5 seconds');   // and the bound it exceeded
    expect(r.text).not.toContain('-32001'); // not the SDK's own opaque code/text
  });

  it('surfaces an ordinary tool-call error verbatim, without the timeout translation swallowing it', async () => {
    const client = fakeClient({ callTool: vi.fn().mockRejectedValue(new Error('ECONNRESET: socket hang up')) });
    const conn = createConnection(server, { clientFactory: () => client as any });
    await conn.connect();
    const r = await conn.callTool('search', {}, new AbortController().signal);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ECONNRESET: socket hang up');
  });

  // connect() and listTools() need our timeout, or a silent server freezes session creation for ~120s.
  it('bounds a hung connect() so it cannot freeze session creation', async () => {
    vi.useFakeTimers();
    const client = fakeClient({ connect: vi.fn(() => new Promise(() => {})) }); // never settles
    const conn = createConnection(server, { clientFactory: () => client as any, connectTimeoutMs: 2000 });
    const p = conn.connect();
    let settled = false;
    p.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBe(true);
    expect(conn.state).toBe('error');
    expect(conn.lastError).toContain('Demo');   // names the SERVER
    expect(conn.lastError).toContain('2 seconds');   // and the bound it exceeded
    vi.useRealTimers();
  });

  it('marks a tool error result as an error without throwing', async () => {
    const client = fakeClient({ callTool: vi.fn().mockResolvedValue({
      isError: true, content: [{ type: 'text', text: 'query rejected: bad syntax' }],
    }) });
    const conn = createConnection(server, { clientFactory: () => client as any });
    await conn.connect();
    const r = await conn.callTool('search', {}, new AbortController().signal);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('bad syntax');
  });
});
