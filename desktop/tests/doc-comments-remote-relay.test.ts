// docComments over WS remote access (design §1.6): the same main-process store as desktop, and a browser that
// called docComments:watch gets an unprompted docComments:changed push.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __resetDocCommentsWatcherForTest, initDocCommentsWatcher } from '../src/main/doc-comments/doc-comments-watcher';

// Same module mocks remote-server.test.ts needs to import remote-server.ts, copied so a test lives with its
// feature.
vi.mock('ws', async () => {
  const { EventEmitter: EE } = await import('events');
  class MockWebSocketServer extends EE {
    clients = new Set();
    close = vi.fn((cb?: () => void) => cb?.());
    constructor(_opts?: any) { super(); }
  }
  const MockWebSocket: any = vi.fn();
  MockWebSocket.OPEN = 1;
  return { WebSocketServer: MockWebSocketServer, WebSocket: MockWebSocket };
});

vi.mock('../src/main/remote-config', async () => {
  const actual = await vi.importActual<typeof import('../src/main/remote-config')>('../src/main/remote-config');
  return {
    ...actual,
    RemoteConfig: Object.assign(
      function RemoteConfigStub() {} as unknown as typeof actual.RemoteConfig,
      actual.RemoteConfig,
      { detectTailscale: vi.fn(async () => ({ installed: true, connected: true, ip: '100.64.0.1', hostname: 'test-host', url: 'http://test-host:9900' })) },
    ),
  };
});

vi.mock('http', async () => {
  const { EventEmitter: EE } = await import('events');
  function createServer(_handler?: any) {
    const emitter: any = new EE();
    return Object.assign(emitter, {
      listen: vi.fn((_port: number, hostOrCb?: any, maybeCb?: () => void) => {
        (typeof hostOrCb === 'function' ? hostOrCb : maybeCb)?.();
        return emitter;
      }),
      close: vi.fn((cb?: () => void) => cb?.()),
    });
  }
  return { default: { createServer }, createServer };
});

// The same projectRoot gate as desktop: a live session's cwd counts as "known", so tests register their temp
// root in `cwds`.
function mockSessionManager(cwds: string[] = []): any {
  return Object.assign(new EventEmitter(), {
    listSessions: vi.fn(() => cwds.map((cwd) => ({ cwd, status: 'active' }))),
  });
}

function mockHookRelay(): any {
  return new EventEmitter();
}

function mockRemoteConfig(): any {
  return { enabled: true, port: 9900, passwordHash: null, toSafeObject: () => ({}) };
}

describe('docComments over remote access', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-remote-'));
  });

  it('list/add work over the WS surface, the same main-process store desktop windows use', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:add', id: 'req-1',
      payload: { path: 'docs/plan.md', projectRoot: root, selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } }, text: 'hi', author: 'user' },
    }));
    expect(sent[0].payload).toEqual({ ok: true, id: expect.any(String) });
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-2', payload: { path: 'docs/plan.md', projectRoot: root },
    }));
    expect(sent[1].payload.ok).toBe(true);
    expect(sent[1].payload.comments).toHaveLength(1);
  });

  // Desktop parity with Android: a missing selector is refused.
  it('refuses docComments:add over the WS surface when selector is missing (Android parity)', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:add', id: 'req-1',
      payload: { path: 'docs/plan.md', projectRoot: root, text: 'hi', author: 'user' },
    }));
    expect(sent[0].payload).toEqual({ ok: false, error: 'missing-field', field: 'selector' });
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-2', payload: { path: 'docs/plan.md', projectRoot: root },
    }));
    expect(sent[1].payload.comments ?? []).toHaveLength(0);
  });

  // The renderer mints the comment id; the WS surface forwards it.
  it('forwards a caller-supplied id straight through over the WS surface (F4, T5 review)', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    const callerId = 'c-cafecafe-cafe-4caf-8caf-cafecafecafe';
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:add', id: 'req-1',
      payload: { path: 'docs/plan.md', projectRoot: root, selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } }, text: 'hi', author: 'user', id: callerId },
    }));
    expect(sent[0].payload).toEqual({ ok: true, id: callerId });
  });

  // Edit/delete share one dispatch module with desktop IPC.
  it('docComments:edit/:edit-reply/:delete/:delete-reply round-trip over the WS surface', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:add', id: 'req-1',
      payload: { path: 'docs/plan.md', projectRoot: root, selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } }, text: 'original', author: 'user' },
    }));
    const id = sent[0].payload.id;
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:reply', id: 'req-2', payload: { path: 'docs/plan.md', projectRoot: root, id, text: 'a reply', author: 'user' },
    }));
    const replyId = sent[1].payload.reply.id;

    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:edit', id: 'req-3', payload: { path: 'docs/plan.md', projectRoot: root, id, text: 'rewritten' },
    }));
    expect(sent[2].payload).toEqual({ ok: true });
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:edit-reply', id: 'req-4', payload: { path: 'docs/plan.md', projectRoot: root, id, replyId, text: 'reply rewritten' },
    }));
    expect(sent[3].payload).toEqual({ ok: true, reply: expect.objectContaining({ text: 'reply rewritten' }) });

    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-5', payload: { path: 'docs/plan.md', projectRoot: root },
    }));
    expect(sent[4].payload.comments[0]).toMatchObject({ text: 'rewritten' });
    expect(sent[4].payload.comments[0].replies[0]).toMatchObject({ text: 'reply rewritten' });

    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:delete-reply', id: 'req-6', payload: { path: 'docs/plan.md', projectRoot: root, id, replyId },
    }));
    expect(sent[5].payload).toEqual({ ok: true });
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:delete', id: 'req-7', payload: { path: 'docs/plan.md', projectRoot: root, id },
    }));
    expect(sent[6].payload).toEqual({ ok: true });

    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-8', payload: { path: 'docs/plan.md', projectRoot: root },
    }));
    expect(sent[7].payload.comments).toEqual([]);
  });

  // .xlsx mutations are real over WS too. q3.xlsx has two sheets, so the selector names `sheet`; legacy Notes
  // are never surfaced, so `list` reads zero until a thread is added.
  it('list on a .xlsx target reads the file over the WS surface; add writes for real', async () => {
    const fixturesDir = path.join(__dirname, 'fixtures', 'doc-comments');
    await fs.promises.mkdir(path.join(root, 'reports'), { recursive: true });
    await fs.promises.copyFile(path.join(fixturesDir, 'q3-sales-by-rep.xlsx'), path.join(root, 'reports', 'q3.xlsx'));
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-1', payload: { path: 'reports/q3.xlsx', projectRoot: root },
    }));
    expect(sent[0].payload.ok).toBe(true);
    expect(sent[0].payload.comments).toEqual([]);
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:add', id: 'req-2',
      payload: {
        path: 'reports/q3.xlsx', projectRoot: root,
        selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1', sheet: 'Q3' } },
        text: 'x', author: 'user',
      },
    }));
    expect(sent[1].payload).toEqual({ ok: true, id: expect.stringMatching(/^xt-/), text: 'x' });
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-3', payload: { path: 'reports/q3.xlsx', projectRoot: root },
    }));
    expect(sent[2].payload.ok).toBe(true);
    expect(sent[2].payload.comments.length).toBeGreaterThan(0);
  });

  // T11: a .docx target's mutations are real over the remote WS surface too
  // (T3 built BOTH desktop IPC and this WS surface off the same dispatch
  // module — they must never disagree about which formats are real).
  it('list on a .docx target reads the file over the WS surface; add writes for real', async () => {
    const fixturesDir = path.join(__dirname, 'fixtures', 'doc-comments');
    await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
    await fs.promises.copyFile(path.join(fixturesDir, 'launch-brief.docx'), path.join(root, 'docs', 'launch-brief.docx'));
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:list', id: 'req-1', payload: { path: 'docs/launch-brief.docx', projectRoot: root },
    }));
    expect(sent[0].payload.ok).toBe(true);
    expect(sent[0].payload.comments.length).toBeGreaterThan(0);
    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:add', id: 'req-2',
      payload: {
        path: 'docs/launch-brief.docx', projectRoot: root,
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out', prefix: '', suffix: '', occurrence: 0 } },
        text: 'x', author: 'user',
      },
    }));
    expect(sent[1].payload).toEqual({ ok: true, id: expect.stringMatching(/^w-/), text: 'x' });
  });

  it('refuses a ../../etc/passwd-shaped path over the WS surface, same as desktop (F3/F1)', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    await server.handleMessage({ id: 'phone-a', ws }, JSON.stringify({
      type: 'docComments:list', id: 'req-1', payload: { path: '../../../../etc/passwd', projectRoot: root },
    }));
    expect(sent[0].payload).toEqual({ ok: false, error: 'path-outside-project' });
  });

  it('a WS-connected browser that called docComments:watch gets an UNPROMPTED push on a comment change (review 2, F6)', async () => {
    __resetDocCommentsWatcherForTest();
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    // ipc-handlers.ts wires this watcher's emit to remoteServer.broadcast once at start; this stand-in drives
    // only that half (keep it matching, `projectRoot` included).
    initDocCommentsWatcher((sourcePath, projectRoot) => server.broadcast({ type: 'docComments:changed', payload: { path: sourcePath, projectRoot } }));
    const sent: any[] = [];
    const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
    const client = { id: 'phone-a', ws };
    server.clients.add(client);

    await server.handleMessage(client, JSON.stringify({
      type: 'docComments:watch', id: 'req-watch', payload: { path: 'docs/live.md', projectRoot: root },
    }));
    expect(sent[0].payload.ok).toBe(true);

    sent.length = 0;
    // A change made through a SEPARATE path (main's own store, standing in
    // for a desktop window's own edit) must still reach this remote browser
    // unprompted — proving the relay, not just the request/response wiring.
    const deadline = Date.now() + 12_500;
    let pushed = false;
    for (let attempt = 0; Date.now() < deadline && !pushed; attempt++) {
      const addWs: any = { readyState: 1, send: () => {} };
      await server.handleMessage({ id: 'desktop-writer', ws: addWs }, JSON.stringify({
        type: 'docComments:add', id: `req-add-${attempt}`,
        payload: { path: 'docs/live.md', projectRoot: root, selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } }, text: `x${attempt}`, author: 'user' },
      }));
      const attemptDeadline = Date.now() + 2500;
      while (Date.now() < attemptDeadline) {
        if (sent.some((s) => s.type === 'docComments:changed')) { pushed = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(pushed).toBe(true);
    const evt = sent.find((s) => s.type === 'docComments:changed');
    expect(evt.payload).toEqual({ path: 'docs/live.md', projectRoot: root });
  });

  describe('projectRoot gate over the WS surface (post-T3 build review, F1 — blocker)', () => {
    // RED-BEFORE-GREEN: against the pre-fix commit (58ee463df) every case
    // here resolves ok:true (or a store-level error unrelated to the root)
    // instead of refusing.
    it('refuses "/" as projectRoot the same way desktop IPC does', async () => {
      const { RemoteServer } = await import('../src/main/remote-server');
      // Deliberately NO session registered for '/' — a forged root must not
      // pass just because SOME session is live.
      const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
      const sent: any[] = [];
      const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
      await server.handleMessage({ id: 'phone-a', ws }, JSON.stringify({
        type: 'docComments:add', id: 'req-1',
        payload: { path: 'docs/plan.md', projectRoot: '/', selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } }, text: 'x', author: 'user' },
      }));
      expect(sent[0].payload).toEqual({ ok: false, error: 'unknown-project-root' });
    });

    it('refuses an unregistered temp directory that is not this client’s live session root', async () => {
      const forged = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-remote-forged-'));
      try {
        const { RemoteServer } = await import('../src/main/remote-server');
        // The session manager knows about `root`, not `forged` — a phone
        // naming a directory no live session actually runs in must refuse,
        // exactly design §8's "every root a phone names is checked" rule.
        const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
        const sent: any[] = [];
        const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
        await server.handleMessage({ id: 'phone-a', ws }, JSON.stringify({
          type: 'docComments:list', id: 'req-1', payload: { path: 'docs/plan.md', projectRoot: forged },
        }));
        expect(sent[0].payload).toEqual({ ok: false, error: 'unknown-project-root' });
      } finally {
        await fs.promises.rm(forged, { recursive: true, force: true });
      }
    });

    it('refuses watch/unwatch for an unknown projectRoot too', async () => {
      const { RemoteServer } = await import('../src/main/remote-server');
      const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
      const sent: any[] = [];
      const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
      const client = { id: 'phone-a', ws };
      await server.handleMessage(client, JSON.stringify({
        type: 'docComments:watch', id: 'req-1', payload: { path: 'docs/plan.md', projectRoot: '/' },
      }));
      expect(sent[0].payload).toEqual({ ok: false, error: 'unknown-project-root' });
      await server.handleMessage(client, JSON.stringify({
        type: 'docComments:unwatch', id: 'req-2', payload: { path: 'docs/plan.md', projectRoot: '/' },
      }));
      expect(sent[1].payload).toEqual({ ok: false, error: 'unknown-project-root' });
    });
  });

  describe('fallback (no projectRoot) source-file gate over the WS surface (F1 blocker, Gate 2)', () => {
    it('refuses an untracked absolute .docx path with no projectRoot over remote, same as desktop', async () => {
      const fixturesDir = path.join(__dirname, 'fixtures', 'doc-comments');
      const loose = path.join(root, 'untracked.docx');
      await fs.promises.copyFile(path.join(fixturesDir, 'launch-brief.docx'), loose);
      const { RemoteServer } = await import('../src/main/remote-server');
      // No projectRoot in the payload at all — the fallback path — so the
      // session-cwd gate above never even runs; Gate 2 (authorizeBytesRead)
      // is what must refuse this.
      const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
      const sent: any[] = [];
      const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
      await server.handleMessage({ id: 'phone-a', ws }, JSON.stringify({
        type: 'docComments:list', id: 'req-1', payload: { path: loose },
      }));
      expect(sent[0].payload).toEqual({ ok: false, error: 'path-not-tracked' });
    });

    // A watch must pass the same gate `list` does, or an authenticated client could watch any absolute
    // .docx/.xlsx and learn that it exists and when it changes.
    it('refuses to watch an untracked absolute .docx path with no projectRoot over remote', async () => {
      const fixturesDir = path.join(__dirname, 'fixtures', 'doc-comments');
      const loose = path.join(root, 'untracked-watch.docx');
      await fs.promises.copyFile(path.join(fixturesDir, 'launch-brief.docx'), loose);
      const { RemoteServer } = await import('../src/main/remote-server');
      const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
      const sent: any[] = [];
      const ws: any = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
      await server.handleMessage({ id: 'phone-a', ws }, JSON.stringify({
        type: 'docComments:watch', id: 'req-1', payload: { path: loose },
      }));
      expect(sent[0].payload).toEqual({ ok: false, error: 'path-not-tracked' });
    });
  });
});

// A phone's socket closing must also clear the main-process watch bookkeeping, not just the watcher refcount.
describe('docComments:watch bookkeeping on phone socket close', () => {
  it('forgets the phone watch keys when its socket closes', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-close-'));
    await fs.promises.writeFile(path.join(root, 'a.md'), 'x');
    const { RemoteServer } = await import('../src/main/remote-server');
    const { __watchedTargetKeyCountForTest } = await import('../src/main/ipc/doc-comments');
    const server: any = new RemoteServer(mockSessionManager([root]), mockHookRelay(), mockRemoteConfig());
    const sent: any[] = [];
    const ws: any = Object.assign(new EventEmitter(), { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) });
    const client = { id: 'phone-close', ws };
    await server.handleMessage(client, JSON.stringify({ type: 'docComments:watch', id: 'w1', payload: { path: 'a.md', projectRoot: root } }));
    expect(sent[0].payload.ok).toBe(true);
    expect(__watchedTargetKeyCountForTest()).toBeGreaterThan(0);
    ws.emit('close');
    // Ids restart per server, so earlier tests' stale keys may share this id; all must be gone either way.
    expect(__watchedTargetKeyCountForTest()).toBe(0);
    __resetDocCommentsWatcherForTest();
  });
});
