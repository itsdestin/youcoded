// After a pause the backend tests its line to the app by asking anything (iPhone, 2026-12-04): host-bridge.ts
// refreshHostLine. Any answer, even a refusal, proves the line; silence replaces it.
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

async function fakeApp(answer: boolean): Promise<{ port: number; connections: () => number; close: () => void }> {
  let connections = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    connections++; sockets.add(s);
    s.setEncoding('utf8');
    s.on('error', () => {});
    s.on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (answer && msg.id != null) s.write(JSON.stringify({ id: msg.id, error: `The phone has no '${msg.method}'.` }) + '\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as net.AddressInfo).port,
    connections: () => connections,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}

describe('refreshHostLine', () => {
  let app: Awaited<ReturnType<typeof fakeApp>> | null = null;
  afterEach(() => { app?.close(); app = null; delete process.env.YOUCODED_HOST_SOCKET; vi.resetModules(); });

  it('reports no app on a computer', async () => {
    delete process.env.YOUCODED_HOST_SOCKET;
    const { refreshHostLine } = await import('../src/main/headless/host-bridge');
    expect(await refreshHostLine()).toBe('no-app');
  });

  it('keeps a line whose app answers, even with a refusal', async () => {
    app = await fakeApp(true);
    process.env.YOUCODED_HOST_SOCKET = `tcp:${app.port}`;
    const bridge = await import('../src/main/headless/host-bridge');
    await expect(bridge.hostCall('anything')).rejects.toThrow(/has no/);
    expect(await bridge.refreshHostLine(500)).toBe('answering');
    expect(app.connections()).toBe(1);
  });

  it('replaces a line that looks open but carries nothing', async () => {
    app = await fakeApp(false);
    process.env.YOUCODED_HOST_SOCKET = `tcp:${app.port}`;
    const bridge = await import('../src/main/headless/host-bridge');
    bridge.onHostEvent(() => {});
    await vi.waitFor(() => expect(app!.connections()).toBe(1));
    expect(await bridge.refreshHostLine(200)).toBe('reconnecting');
    await vi.waitFor(() => expect(app!.connections()).toBe(2), { timeout: 4000 });
  });
});
