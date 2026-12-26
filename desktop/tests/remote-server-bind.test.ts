import { describe, expect, it, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import net from 'net';

/**
/**
 * Other devices reach this computer only through Tailscale; the home-network address does not answer.
 * Starts the real server and inspects the socket. 127.0.0.1 stands in for the tailnet IP (no CI runner
 * has one) via a mocked detectTailscale; `ws` is left real and no socket is opened.
 */

const detection: { installed: boolean; connected: boolean; ip: string | null } =
  { installed: true, connected: true, ip: '127.0.0.1' };

vi.mock('../src/main/remote-config', async () => {
  const actual = await vi.importActual<typeof import('../src/main/remote-config')>('../src/main/remote-config');
  return {
    ...actual,
    RemoteConfig: Object.assign(
      function RemoteConfigStub() { /* tests pass their own config object */ } as unknown as typeof actual.RemoteConfig,
      actual.RemoteConfig,
      {
        detectTailscale: vi.fn(async () => ({
          installed: detection.installed,
          connected: detection.connected,
          ip: detection.ip,
          hostname: 'test-host',
          url: detection.ip ? `http://test-host:9900` : null,
        })),
      },
    ),
  };
});

function makeServer() {
  // Typed `any`, matching tests/remote-access-server.test.ts: RemoteServer's real SessionManager/
  // HookRelay types carry many fields these tests never touch, and this file only exercises
  // start()'s bind/error paths.
  const mockSessionManager: any = Object.assign(new EventEmitter(), {
    listSessions: vi.fn(() => []),
    createSession: vi.fn(),
    destroySession: vi.fn(),
    sendInput: vi.fn(),
    resizeSession: vi.fn(),
  });
  const mockHookRelay: any = Object.assign(new EventEmitter(), { respond: vi.fn(() => true) });
  const config: any = {
    enabled: true,
    // Port 0 asks the OS for a free ephemeral port — a fixed port would collide
    // across parallel CI runners; see .claude/rules/test-suite-hygiene.md.
    port: 0,
    passwordHash: '$2b$10$fakehash',
    verifyPassword: vi.fn(async () => false),
  };
  return { mockSessionManager, mockHookRelay, config };
}

let server: import('../src/main/remote-server').RemoteServer | null = null;

afterEach(() => {
  // No fixed sleeps: stop() synchronously clears the ping/upload timers and closes
  // the real socket this suite opened, so nothing outlives the test.
  server?.stop();
  server = null;
  detection.installed = true;
  detection.connected = true;
  detection.ip = '127.0.0.1';
});

describe('the listener is private by construction', () => {
  it('binds the address Tailscale reports, not every interface', async () => {
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);

    await server.start();

    // Reach into the private httpServer the way tests/files-from-a-phone.test.ts reaches into
    // other private state — there is no public accessor, and adding one only for a test
    // would be a larger change than the pin it replaces.
    const address = (server as any).httpServer.address();
    expect(address.address).toBe('127.0.0.1');
    expect(address.port).toBeGreaterThan(0);
  });

  it('compresses large messages to a phone (conversation loads cross a slow relay)', async () => {
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);
    await server.start();
    expect((server as any).wss.options.perMessageDeflate).toMatchObject({ threshold: 1024, zlibDeflateOptions: { level: 1 } });
  });

  it('a port something else holds is a failed start with the system’s reason, not a thrown error', async () => {
    const { createServer } = await import('net');
    const holder = createServer();
    await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r));
    try {
      const { mockSessionManager, mockHookRelay, config } = makeServer();
      config.port = (holder.address() as { port: number }).port;
      const { RemoteServer } = await import('../src/main/remote-server');
      server = new RemoteServer(mockSessionManager, mockHookRelay, config);
      await expect(server.start()).rejects.toThrow(/EADDRINUSE/);
      expect(server.isRunning()).toBe(false);
    } finally { holder.close(); }
  });

  // WHY: this page is readable by anyone who can reach the port without signing in. If it ever
  // also listed paired devices or sessions, a stranger could see who uses this computer before
  // knowing the password. It must say exactly one thing: whether a password still needs setting.
  it('/remote-state tells a not-signed-in visitor one fact and nothing else', async () => {
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);
    await server.start();
    const { port } = (server as any).httpServer.address();
    const http = await import('node:http');
    const body = await new Promise<string>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/remote-state' }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve(text));
      }).on('error', reject);
    });
    expect(JSON.parse(body)).toEqual({ needsSetup: false });
  });

  it('two starts at once bind one listener, and the terminal is relayed once', async () => {
    // The Tailscale retry, the wake handler and the settings switch can all start it; a second bind rolled the first one back.
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);
    const before = mockSessionManager.listenerCount('pty-output');
    await Promise.all([server.start(), server.start()]);
    expect(server.isRunning()).toBe(true);
    expect((server as any).httpServer.listening).toBe(true);
    expect(mockSessionManager.listenerCount('pty-output')).toBe(before + 1);
  });

  it('refuses to start without a private address instead of falling back', async () => {
    // The fallback IS the open listener this batch exists to remove: binding every
    // interface is what makes conversations readable by anything on the same wifi.
    detection.connected = false;
    detection.ip = null;
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);

    await expect(server.start()).rejects.toThrow(
      'Tailscale is installed but not connected, so there is no private address to listen on.',
    );
    expect(server.isRunning()).toBe(false);
  });

  it('starts by itself once Tailscale connects after the app opened', async () => {
    // The app opens at login before Tailscale has connected; remote access must not stay off all day.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      detection.connected = false;
      detection.ip = null;
      const { mockSessionManager, mockHookRelay, config } = makeServer();
      const { RemoteServer } = await import('../src/main/remote-server');
      server = new RemoteServer(mockSessionManager, mockHookRelay, config);
      await expect(server.start()).rejects.toThrow(/not connected/);
      detection.connected = true;
      detection.ip = '127.0.0.1';
      await vi.advanceTimersByTimeAsync(20_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(server!.isRunning()).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not keep looking for Tailscale that is not installed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      detection.installed = false;
      detection.connected = false;
      detection.ip = null;
      const { mockSessionManager, mockHookRelay, config } = makeServer();
      const { RemoteServer } = await import('../src/main/remote-server');
      const { RemoteConfig } = await import('../src/main/remote-config');
      server = new RemoteServer(mockSessionManager, mockHookRelay, config);
      await expect(server.start()).rejects.toThrow(/not installed/);
      const calls = (RemoteConfig.detectTailscale as any).mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect((RemoteConfig.detectTailscale as any).mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says which of the two Tailscale problems it is', async () => {
    // "Not installed" and "installed but not connected" need different next steps, and
    // guessing between them is the invented-cause failure the standards forbid.
    detection.installed = false;
    detection.connected = false;
    detection.ip = null;
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);

    await expect(server.start()).rejects.toThrow(
      'Tailscale is not installed, so there is no private address to listen on.',
    );
  });
});

describe('a listen that fails at launch', () => {
  // A port briefly busy, or a Tailscale address not ready yet, must not leave remote access off until restart.
  it('is tried again, and remote access comes up once the port is free', async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    config.port = (taken.address() as net.AddressInfo).port;
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await expect(server.start()).rejects.toThrow(/EADDRINUSE/);
      await new Promise<void>((resolve) => taken.close(() => resolve()));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect((server as any).running).toBe(true));
    } finally { vi.useRealTimers(); }
  });
});

// WHY (replaces the remote-status-channel source pin, 2026-11-03): the Settings light follows
// getStatus(), so getStatus() must report what the listener really did — never the switch.
describe('the status the Settings light reads', () => {
  it('reports listening once the port is bound, and tells subscribers', async () => {
    const { mockSessionManager, mockHookRelay, config } = makeServer();
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(mockSessionManager, mockHookRelay, config);
    const seen: string[] = [];
    server.onStatusChange((s) => seen.push(s.state));
    expect(server.getStatus().state).toBe('stopped');
    await server.start();
    expect(server.getStatus().state).toBe('listening');
    expect(seen).toContain('listening');
  });

  it('reports failed with the system\'s own reason when the port is taken, though the switch is on', async () => {
    const http = await import('node:http');
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { mockSessionManager, mockHookRelay, config } = makeServer();
      config.port = (blocker.address() as import('node:net').AddressInfo).port;
      const { RemoteServer } = await import('../src/main/remote-server');
      server = new RemoteServer(mockSessionManager, mockHookRelay, config);
      const seen: string[] = [];
      server.onStatusChange((s) => seen.push(s.state));
      await expect(server.start()).rejects.toThrow();
      const status = server.getStatus();
      expect(status.state).toBe('failed');
      expect(status.reason).toMatch(/EADDRINUSE/);
      expect(seen).toContain('failed');
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
