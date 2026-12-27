// What the real SessionManager hands the worker for chats that move between devices or are watched from a phone. Only the
// PTY worker and Electron are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';
import { SessionManager } from '../src/main/session-manager';
import * as logger from '../src/main/logger';

const tmpDir = os.tmpdir();
const handlers: Record<string, (...args: any[]) => void> = {};
const captureOn = (...[event, cb]: any[]) => { handlers[event] = cb; };
const mockWorker: any = { send: vi.fn(), on: vi.fn(captureOn), off: vi.fn(), disconnect: vi.fn(), kill: vi.fn(), stderr: { on: vi.fn() } };
vi.mock('child_process', () => ({ fork: vi.fn(() => mockWorker), spawn: vi.fn(() => mockWorker) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn(() => tmpDir) } }));

let manager: SessionManager;
beforeEach(() => { vi.clearAllMocks(); mockWorker.on = vi.fn(captureOn); mockWorker.send = vi.fn(); manager = new SessionManager(); });
afterEach(() => { manager.destroyAll(); vi.restoreAllMocks(); });

const base = { name: 'cc', cwd: tmpDir, skipPermissions: false };
const spawned = () => mockWorker.send.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m.type === 'spawn').at(-1).args as string[];
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('what a moved chat is launched with', () => {
  it('gets a read rule for exactly the folders it was given, in the absolute form, and no right to edit them', () => {
    manager.createSession({ ...base, readDirs: ['/home/u/.config/youcoded/mesh/side/att', 'C:\\Users\\u\\att'] });
    const allowed = spawned().slice(spawned().indexOf('--allowedTools') + 1);
    expect(allowed).toContain('Read(//home/u/.config/youcoded/mesh/side/att/**)');
    expect(allowed).toContain('Read(//c/Users/u/att/**)');
    expect(spawned()).not.toContain('--add-dir');
  });
  it('a folder whose path means something in a rule gets none', () => {
    manager.createSession({ ...base, readDirs: ['/home/u/(x)/att', '/home/u/[x]/att', '/home/u/a*/att', "/home/u/it's/att"] });
    expect(spawned().filter((a) => a.startsWith('Read('))).toEqual([]);
  });
  it('gets its own effort and Fast mode as flags, and nothing is typed', () => {
    manager.createSession({ ...base, resumeSessionId: 'abc', launchEffort: 'max', launchFastSettings: '/u/launch-fast-on.json' });
    expect(after(spawned(), '--effort')).toBe('max');
    expect(after(spawned(), '--settings')).toBe('/u/launch-fast-on.json');
    expect(mockWorker.send.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m.type.startsWith('input'))).toEqual([]);
  });
  it('with no values of its own gets neither flag', () => {
    manager.createSession({ ...base, resumeSessionId: 'abc' });
    expect(spawned()).not.toContain('--effort');
    expect(spawned()).not.toContain('--settings');
  });
  it('a new chat another device asked for uses the id the app chose; a resumed chat does not', () => {
    manager.createSession({ ...base, conversationId: 'chosen-id' });
    expect(after(spawned(), '--session-id')).toBe('chosen-id');
    manager.createSession({ ...base, resumeSessionId: 'abc', conversationId: 'chosen-id' });
    expect(spawned()).not.toContain('--session-id');
    expect(manager.createSession({ ...base, provider: 'antigravity', conversationId: 'agy-chosen' }).id).toBe('agy-chosen');
  });
});

describe('a watching phone’s width', () => {
  /** A 120x30 session; `screen` is what the program prints, `sizes` every resize since. */
  function lending(first = '\x1b[?1049h') {
    const info = manager.createSession({ ...base, cols: 120, rows: 30 });
    const onMessage = mockWorker.on.mock.calls.filter((c: any) => c[0] === 'message').at(-1)![1];
    const screen = (data: string) => onMessage({ type: 'data', data });
    screen(first);
    mockWorker.send.mockClear();
    const sizes = () => mockWorker.send.mock.calls.map((c: any) => c[0]).filter((m: any) => m.type === 'resize').map((m: any) => `${m.cols}x${m.rows}`);
    return { id: info.id, screen, sizes, lend: (cols: number | null) => manager.lendWidth(info.id, cols) };
  }
  it('a visitor’s size is lent: ending the visit restores the window’s own', () => {
    const t = lending();
    manager.resizeSession(t.id, 138, 39);
    manager.resizeSession(t.id, 50, 47, true);
    manager.endVisit(t.id); manager.endVisit(t.id);
    expect(t.sizes()).toEqual(['138x39', '50x47', '138x39']);
    const u = lending(); // no window ever sized it: back to the size before the first visit
    manager.resizeSession(u.id, 50, 47, true); manager.resizeSession(u.id, 60, 40, true); manager.endVisit(u.id);
    expect(u.sizes()).toEqual(['50x47', '60x40', '120x30']);
  });
  it('outside full screen nothing is resized until somebody here looks, then once', () => {
    const t = lending('$ ');
    manager.resizeSession(t.id, 138, 39);
    manager.resizeSession(t.id, 50, 47, true);
    mockWorker.send.mockClear();
    for (let i = 0; i < 3; i++) { manager.endVisit(t.id); manager.resizeSession(t.id, 50, 47, true); }
    manager.terminalLooked(t.id); // the visitor is still there
    manager.endVisit(t.id);
    expect(t.sizes()).toEqual([]);
    manager.terminalLooked(t.id); manager.terminalLooked(t.id);
    expect(t.sizes()).toEqual(['138x39']);
  });
  it('a plain shell tab gets its size back without anybody looking', () => {
    const t = lending('$ ');
    manager.getSession(t.id)!.provider = 'shell';
    manager.resizeSession(t.id, 50, 47, true); manager.endVisit(t.id);
    expect(t.sizes()).toEqual(['50x47', '120x30']);
  });
  it('sits on top of a visit, and each gives back only its own', () => {
    const t = lending();
    manager.resizeSession(t.id, 100, 47, true);
    t.lend(50); t.lend(null);
    expect(t.sizes()).toEqual(['100x47', '50x47', '100x47']);
    mockWorker.send.mockClear();
    t.lend(50); manager.endVisit(t.id); t.lend(null);
    expect(t.sizes()).toEqual(['50x47', '50x30', '120x30']);
  });
  it('is lent in full screen; a size set while lent wins', () => {
    const t = lending();
    t.lend(null); t.lend(39); t.lend(500); // nothing lent; too narrow; wider than the window
    expect(t.sizes()).toEqual([]);
    t.lend(50); t.lend(null);
    expect(t.sizes()).toEqual(['50x30', '120x30']);
    mockWorker.send.mockClear();
    t.lend(50); manager.resizeSession(t.id, 100, 40); t.screen('\x1b[?1049l\x1b[?1049h'); t.lend(null);
    expect(t.sizes()).toEqual(['50x30', '100x40']);
  });
  it('is not applied outside full screen; a program that goes full screen while looked at is fitted then', () => {
    const t = lending('$ ');
    t.lend(50); t.lend(60); t.lend(null);
    expect(t.sizes()).toEqual([]);
    t.lend(50); t.screen('text\x1b[?10'); t.screen('49h'); // the code split between two chunks
    expect(t.sizes()).toEqual(['50x30']);
  });
  it('leaving full screen resizes nothing; the width is still given back once the looking stops', () => {
    const t = lending();
    t.lend(50); t.screen('\x1b[?1049l'); t.lend(90);
    expect(t.sizes()).toEqual(['50x30']);
    t.screen('\x1b[?1049h');
    t.screen('\x1b[?1049l'); t.lend(null);
    expect(t.sizes()).toEqual(['50x30', '90x30', '120x30']);
  });
});

describe('a worker pipe closing while the app quits', () => {
  const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const levels = (spy: any) => spy.mock.calls.map((c: any[]) => c[0]);
  it('is not an error', () => {
    const spy = vi.spyOn(logger, 'log').mockImplementation(() => undefined);
    manager.createSession(base);
    const onError = handlers.error;
    manager.destroyAll();
    expect(manager.isShuttingDown()).toBe(true);
    onError(epipe());
    expect(levels(spy)).not.toContain('ERROR');
  });
  it('the same error while running, and another error while quitting, still are', () => {
    const spy = vi.spyOn(logger, 'log').mockImplementation(() => undefined);
    manager.createSession(base);
    handlers.error(epipe());
    expect(levels(spy).filter((l: string) => l === 'ERROR')).toHaveLength(1);
    manager.createSession(base);
    const onError = handlers.error;
    manager.destroyAll();
    onError(new Error('spawn node ENOENT'));
    expect(levels(spy).filter((l: string) => l === 'ERROR')).toHaveLength(2);
  });
});
