// The desktop window's `session.play` is the REAL preload, run here as the window runs it: a filled window hears only what that
// function hands its listeners. WHY this test exists: the earlier fix put an Antigravity chat's mode, model
// and context size into the computer's fill (session-open.test.ts) and every renderer test stood in for `play` with "hand on everything",
// so all passed while a reloaded or second window still showed no mode, model or limits: the preload's allow-list dropped the kind.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { SessionRecords, SESSION_SCOPED_PUSHES } from '../src/main/session-record';
import { openSession, type OpenDeps } from '../src/main/session-open';

const preloadJs = ts.transpileModule(
  readFileSync(new URL('../src/main/preload.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } },
).outputText;

/** Boot the preload with a real event emitter as `ipcRenderer`; return the `window.claude` it exposes and the emitter. */
function bootPreload(): { claude: any; ipc: EventEmitter } {
  const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn(async () => undefined), send: vi.fn(), sendSync: vi.fn() });
  ipc.setMaxListeners(0);
  const exposed: Record<string, any> = {};
  vm.runInNewContext(preloadJs, {
    exports: {}, console, process: { env: {}, platform: 'linux', versions: {} }, location: { search: '' }, URLSearchParams, setTimeout, clearTimeout,
    require: () => ({
      contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { exposed[name] = api; } },
      ipcRenderer: ipc, webFrame: { setZoomFactor: () => {} }, webUtils: { getPathForFile: () => '' },
    }),
  });
  return { claude: exposed.claude, ipc };
}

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
});
