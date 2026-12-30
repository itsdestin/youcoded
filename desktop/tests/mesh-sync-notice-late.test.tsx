// @vitest-environment jsdom
// The open chat's "Files in this project aren't syncing." appears as soon as the app knows, without the person switching tabs (second computer, after a restart).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'fs';
import { join } from 'path';
import { WatchStrip } from '../src/renderer/components/mesh/WatchChat';
import { forgetSharedTabs } from '../src/renderer/components/mesh/session-chat';
import { resetSyncProblems } from '../src/renderer/state/sync-problems';
import { problemWords } from '../src/renderer/components/mesh/mesh-words';
import { setMeshPushSink, settleSessionFolder } from '../src/main/mesh/active';

const problem = { project: 'notes', name: 'notes', folder: '/h/notes', items: [{ reason: 'diverged', at: 1 }], chatIds: [] as string[] };
const install = (tabs: () => unknown[], projects: () => unknown[]) => {
  const listeners = new Set<() => void>();
  (window as any).claude = { session: { list: async () => tabs() }, mesh: {
    syncProblems: async () => ({ ok: true, canResetup: true, projects: projects() }),
    onSyncProblemsChanged: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); },
    chats: async () => [], state: async () => ({ on: true, devices: [] }),
  } };
  return { poke: () => act(async () => { listeners.forEach((l) => l()); }) };
};
const settle = () => act(async () => {});
afterEach(() => { cleanup(); resetSyncProblems(); forgetSharedTabs(); delete (window as any).claude; vi.restoreAllMocks(); });

describe('the notice in an open chat', () => {
  it('finds a chat that was not yet in the tab list another screen had just read', async () => {
    let tabs: unknown[] = [{ id: 'a', cwd: '/h/other' }];
    install(() => tabs, () => [problem]);
    render(<WatchStrip sessionId="a" />); await settle();
    tabs = [...tabs, { id: 'b', cwd: '/h/notes' }];
    render(<WatchStrip sessionId="b" />); await settle();
    expect(screen.getByText(problemWords.notSyncing)).toBeTruthy();
  });
  it('appears and goes while the chat stays open, also when the chat’s folder was settled after the first read', async () => {
    let tabs: unknown[] = [{ id: 'a', cwd: '/h/elsewhere' }];
    let projects: unknown[] = [];
    const app = install(() => tabs, () => projects);
    render(<WatchStrip sessionId="a" />); await settle();
    tabs = [{ id: 'a', cwd: '/h/notes' }]; projects = [problem]; forgetSharedTabs();
    await app.poke(); await settle();
    expect(screen.getByText(problemWords.notSyncing)).toBeTruthy();
    projects = []; await app.poke(); await settle();
    expect(screen.queryByText(problemWords.notSyncing)).toBeNull();
  });
  it('appears when the chat’s folder settles late and the problem list never changes', async () => {
    const tab = { id: 'a', cwd: '/h/elsewhere' };
    const app = install(() => [{ ...tab }], () => [problem]);
    const sent: Promise<void>[] = [];
    setMeshPushSink((channel) => { if (channel === 'mesh:sync-problems-changed') sent.push(app.poke()); });
    render(<WatchStrip sessionId="a" />); await settle();
    expect(screen.queryByText(problemWords.notSyncing)).toBeNull();
    settleSessionFolder(tab, '/h/notes'); await Promise.all(sent); await settle();
    expect(screen.getByText(problemWords.notSyncing)).toBeTruthy();
    settleSessionFolder(tab, '/h/notes');
    expect(sent).toHaveLength(1); // an unchanged folder says nothing
  });
  it('every place a resumed chat’s folder is settled says so', () => {
    const src = readFileSync(join(__dirname, '../src/main/ipc-handlers.ts'), 'utf8');
    expect(src).not.toMatch(/info\.cwd = /);
    expect(src.match(/settleSessionFolder\(info, /g)).toHaveLength(2);
  });
  it('windows that asked while the Mesh was still starting are told once it can answer', () => {
    const boot = readFileSync(join(__dirname, '../src/main/mesh/boot-hook.ts'), 'utf8');
    expect(boot).toMatch(/svc\.onProjectAttention\(\(\) => pushToWindows\(IPC\.MESH_SYNC_PROBLEMS_CHANGED\)\);\n(\s*\/\/.*\n)*\s*pushToWindows\(IPC\.MESH_SYNC_PROBLEMS_CHANGED\);/);
  });
});
