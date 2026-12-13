// Document comments over remote access (a phone or browser on the WebSocket): every docComments:* request reaches the
// same main-process store the desktop windows use, with the same refusals, and a browser that is watching gets a change
// pushed to it without asking.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CELL_A1, SHEET_Q3_A1, WORD_QUOTE, copyFixture, makeRoot, writeUntilSeen } from './helpers/doc-comments-rig';
import { __resetDocCommentsWatcherForTest, initDocCommentsWatcher } from '../src/main/doc-comments/doc-comments-watcher';

// The three module mocks remote-server.ts needs to be imported at all: the WebSocket server, the HTTP listener and
// Tailscale detection.
vi.mock('ws', async () => {
  const { EventEmitter: EE } = await import('events');
  class MockWebSocketServer extends EE { clients = new Set(); close = vi.fn((cb?: () => void) => cb?.()); constructor(_opts?: any) { super(); } }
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
      listen: vi.fn((_port: number, hostOrCb?: any, maybeCb?: () => void) => { (typeof hostOrCb === 'function' ? hostOrCb : maybeCb)?.(); return emitter; }),
      close: vi.fn((cb?: () => void) => cb?.()),
    });
  }
  return { default: { createServer }, createServer };
});

describe('docComments over remote access', () => {
  let root: string;
  let done: () => Promise<void>;
  let server: any;
  let sent: any[];
  beforeEach(async () => {
    ({ root, done } = await makeRoot('ycd-doc-comments-remote-'));
    // A live chat's folder counts as a known project (as it does for a real desktop window).
    const sessions = Object.assign(new EventEmitter(), { listSessions: vi.fn(() => [{ cwd: root, status: 'active' }]) });
    const { RemoteServer } = await import('../src/main/remote-server');
    server = new RemoteServer(sessions as any, new EventEmitter() as any, { enabled: true, port: 9900, passwordHash: null, toSafeObject: () => ({}) } as any);
    sent = [];
  });
  afterEach(async () => { __resetDocCommentsWatcherForTest(); await done(); });

  let n = 0;
  /** One request from a phone; resolves to the reply it was sent. */
  async function ask(type: string, payload: any, client: any = { id: 'phone-a', ws: { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } }) {
    const id = `req-${++n}`;
    await server.handleMessage(client, JSON.stringify({ type, id, payload }));
    return sent.filter((m) => m.id === id).pop()?.payload;
  }
  const F = 'docs/plan.md';

  it('a plain file: add (with the phone\'s own id), reply, edit, delete — and a missing selector is refused like on Android', async () => {
    expect(await ask('docComments:add', { path: F, projectRoot: root, text: 'hi', author: 'user' })).toEqual({ ok: false, error: 'missing-field', field: 'selector' });
    expect((await ask('docComments:list', { path: F, projectRoot: root })).comments ?? []).toHaveLength(0);

    const callerId = 'c-cafecafe-cafe-4caf-8caf-cafecafecafe';
    expect(await ask('docComments:add', { path: F, projectRoot: root, selector: CELL_A1, text: 'original', author: 'user', id: callerId })).toEqual({ ok: true, id: callerId });
    const replied = await ask('docComments:reply', { path: F, projectRoot: root, id: callerId, text: 'a reply', author: 'user' });
    const replyId = replied.reply.id;
    expect(await ask('docComments:edit', { path: F, projectRoot: root, id: callerId, text: 'rewritten' })).toEqual({ ok: true });
    expect(await ask('docComments:edit-reply', { path: F, projectRoot: root, id: callerId, replyId, text: 'reply rewritten' }))
      .toEqual({ ok: true, reply: expect.objectContaining({ text: 'reply rewritten' }) });
    const shown = (await ask('docComments:list', { path: F, projectRoot: root })).comments[0];
    expect(shown).toMatchObject({ text: 'rewritten' });
    expect(shown.replies[0]).toMatchObject({ text: 'reply rewritten' });
    expect(await ask('docComments:delete-reply', { path: F, projectRoot: root, id: callerId, replyId })).toEqual({ ok: true });
    expect(await ask('docComments:delete', { path: F, projectRoot: root, id: callerId })).toEqual({ ok: true });
    expect((await ask('docComments:list', { path: F, projectRoot: root })).comments).toEqual([]);
  });

  it.each([
    ['Word', 'launch-brief.docx', 'docs/launch-brief.docx', WORD_QUOTE, /^w-/, true],
    ['Excel', 'q3-sales-by-rep.xlsx', 'reports/q3.xlsx', SHEET_Q3_A1, /^xt-/, false],
  ])('a %s file is read and written inside the file over the socket, as on desktop', async (_k, fixture, rel, selector, idShape, hasSavedComments) => {
    await copyFixture(root, fixture, rel);
    const before = await ask('docComments:list', { path: rel, projectRoot: root });
    expect(before.ok).toBe(true);
    expect(before.comments.length > 0).toBe(hasSavedComments); // Excel's own legacy Notes are never shown
    expect(await ask('docComments:add', { path: rel, projectRoot: root, selector, text: 'x', author: 'user' })).toEqual({ ok: true, id: expect.stringMatching(idShape), text: 'x' });
    expect((await ask('docComments:list', { path: rel, projectRoot: root })).comments.some((c: any) => c.text === 'x')).toBe(true);
  });

  it('refuses a climbing path, an unknown folder (the root, a stray temp folder), an untracked file with no folder, and a watch on any of them', async () => {
    expect(await ask('docComments:list', { path: '../../../../etc/passwd', projectRoot: root })).toEqual({ ok: false, error: 'path-outside-project' });
    const forged = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-remote-forged-'));
    try {
      // The session manager knows `root`, not these: a phone naming a folder no live chat runs in must be refused.
      for (const bad of ['/', forged]) {
        expect(await ask('docComments:add', { path: F, projectRoot: bad, selector: CELL_A1, text: 'x', author: 'user' }), bad).toEqual({ ok: false, error: 'unknown-project-root' });
        expect(await ask('docComments:list', { path: F, projectRoot: bad }), bad).toEqual({ ok: false, error: 'unknown-project-root' });
        expect(await ask('docComments:watch', { path: F, projectRoot: bad })).toEqual({ ok: false, error: 'unknown-project-root' });
        expect(await ask('docComments:unwatch', { path: F, projectRoot: bad })).toEqual({ ok: false, error: 'unknown-project-root' });
      }
    } finally { await fs.promises.rm(forged, { recursive: true, force: true }); }
    // With no folder named the session-folder check never runs, so the source-file check is what must refuse.
    const loose = await copyFixture(root, 'launch-brief.docx', 'untracked.docx');
    expect(await ask('docComments:list', { path: loose })).toEqual({ ok: false, error: 'path-not-tracked' });
    expect(await ask('docComments:watch', { path: loose })).toEqual({ ok: false, error: 'path-not-tracked' });
  });

  it('a browser that is watching gets a change pushed to it unprompted, with its project', async () => {
    // In production the app's start-up wires this same watcher callback to the remote server's broadcast; this drives
    // that half, alongside the window-side push pinned in commenting-on-a-document.test.ts.
    initDocCommentsWatcher((sourcePath, projectRoot) => server.broadcast({ type: 'docComments:changed', payload: { path: sourcePath, projectRoot } }));
    const watcher = { id: 'phone-a', ws: { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } };
    server.clients.add(watcher);
    expect((await ask('docComments:watch', { path: 'docs/live.md', projectRoot: root }, watcher)).ok).toBe(true);
    sent.length = 0;
    // A change made through a SEPARATE client (standing in for a desktop window's own edit) must still reach the watcher.
    const writer = { id: 'desktop-writer', ws: { readyState: 1, send: () => {} } };
    await writeUntilSeen(
      (i) => ask('docComments:add', { path: 'docs/live.md', projectRoot: root, selector: CELL_A1, text: `x${i}`, author: 'user' }, writer).then(() => undefined),
      () => sent.some((s) => s.type === 'docComments:changed'),
    );
    expect(sent.find((s) => s.type === 'docComments:changed').payload).toEqual({ path: 'docs/live.md', projectRoot: root });
  });

  // A phone's socket closing must also clear the main-process watch bookkeeping, not just the watcher refcount.
  it('forgets a phone\'s watches when its socket closes', async () => {
    const { __watchedTargetKeyCountForTest } = await import('../src/main/ipc/doc-comments');
    const ws: any = Object.assign(new EventEmitter(), { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) });
    expect((await ask('docComments:watch', { path: 'docs/live.md', projectRoot: root }, { id: 'phone-close', ws })).ok).toBe(true);
    expect(__watchedTargetKeyCountForTest()).toBeGreaterThan(0);
    ws.emit('close');
    // Ids restart per server, so earlier tests' stale keys may share this id; all must be gone either way.
    expect(__watchedTargetKeyCountForTest()).toBe(0);
  });
});
