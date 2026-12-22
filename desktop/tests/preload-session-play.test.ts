// The desktop window's `session.play` is the REAL preload, run here as the window runs it: a filled window hears only what that
// function hands its listeners. WHY this test exists: the earlier fix put an Antigravity chat's mode, model
// and context size into the computer's fill (session-open.test.ts) and every renderer test stood in for `play` with "hand on everything",
// so all passed while a reloaded or second window still showed no mode, model or limits: the preload's allow-list dropped the kind.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SessionRecords, SESSION_SCOPED_PUSHES } from '../src/main/session-record';
import { openSession, type OpenDeps } from '../src/main/session-open';
import { bootPreload } from './helpers/preload-vm';

const S = 's1';
const deps = (records: SessionRecords): OpenDeps => ({
  records, knows: () => true, native: () => null,
  page: async () => ({ events: [{ type: 'user-message', sessionId: S, uuid: 'u1', timestamp: 1, data: { text: 'hi' } }], cursor: null, hasMore: false }) as any,
});

describe('the desktop preload replays a fill to the same listeners a live push reaches', () => {
  it('a reloaded or second window hears an Antigravity chat\'s mode, model and context size from the fill', async () => {
    const records = new SessionRecords();
    records.begin(S);
    records.note(S, 'agy:side-update', { sessionId: S, update: { kind: 'config', family: { id: 'g', name: 'Gemini 4 Neon' }, levels: [], level: 'high', mode: 'auto', modes: [] } });
    records.note(S, 'agy:side-update', { sessionId: S, update: { kind: 'usage', used: 10, size: 1000 } });
    const reply: any = await openSession(deps(records), { sessionId: S });
    expect(reply.ok).toBe(true);

    const { claude } = bootPreload();
    const heard: any[] = [];
    claude.on.agySideUpdate((e: any) => heard.push(e.update));
    claude.session.play(reply.after);
    expect(heard.map((u) => u.kind).sort()).toEqual(['config', 'usage']);
    expect(heard.find((u) => u.kind === 'config')).toMatchObject({ mode: 'auto', family: { name: 'Gemini 4 Neon' } });
  });

  it('every session push the computer keeps for a late screen can be replayed (a screen that only missed events is handed them as they were)', () => {
    const { claude, ipc } = bootPreload();
    // WHY session:meta-changed is the one left out: a window receives it with TWO arguments (id, change), not the one payload a
    // replay carries, so replaying it would hand its listener the wrong shape; a fill does not need it (the session list is re-read).
    const replayable = SESSION_SCOPED_PUSHES.filter((t) => t !== 'session:meta-changed');
    const reached: string[] = [];
    for (const type of replayable) ipc.on(type, () => reached.push(type));
    claude.session.play(replayable.map((type) => ({ type, payload: { sessionId: S } })));
    expect(reached).toEqual([...replayable]);
  });

  // The phone's replay (remote-shim playPushes) hands every push to routePush, which drops a kind it has no case or list entry for, as the
  // preload's allow-list did. WHY read from the source: the list is main's (session-record.ts) and the switch the phone page's; no
  // ast-grep rule relates a constant list in one file to case labels in another, and booting the page's shim needs a socket and a host.
  it('the phone replays every session push the computer keeps for a late screen, too', () => {
    const shim = readFileSync(new URL('../src/renderer/remote-shim.ts', import.meta.url), 'utf8').replace(/\r/g, '');
    expect(shim).toMatch(/function playPushes[\s\S]*?routePush\(p\.type, p\.payload\)/);
    const start = shim.indexOf('function routePush(');
    const body = shim.slice(start, shim.indexOf('\n}\n', start));
    const handled = new Set([...body.matchAll(/^\s*case '([^']+)':/gm)].map((m) => m[1]));
    // The kinds with no case of their own are handled by the default branch from one list.
    expect(body).toContain('if (PLAIN_PUSHES.has(type)) dispatchEvent(type, payload);');
    const plain = /const PLAIN_PUSHES[^\n]*\[([\s\S]*?)\n\]\);/.exec(shim)![1];
    for (const m of plain.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)) handled.add(m[1]);
    expect(SESSION_SCOPED_PUSHES.filter((t) => !handled.has(t))).toEqual([]);
  });
});
