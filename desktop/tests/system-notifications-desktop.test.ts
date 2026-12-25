// The Electron half of computer alerts, with Electron faked: what it draws, when a chat counts as in front, and what
// a click does (main/system-notifications-desktop.ts).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const electron = vi.hoisted(() => {
  const state = { focused: null as unknown, notes: [] as any[], handlers: new Map<string, (...a: any[]) => void>() };
  class Notification {
    static isSupported() { return true; }
    on = vi.fn((name: string, fn: (...a: any[]) => void) => { this.handlers.set(name, fn); });
    show = vi.fn();
    close = vi.fn();
    handlers = new Map<string, (...a: any[]) => void>();
    constructor(readonly options: { title: string; body: string; silent: boolean }) { state.notes.push(this); }
  }
  const win = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: vi.fn(() => false),
    restore: vi.fn(), show: vi.fn(), focus: vi.fn(), webContents: { send: vi.fn() },
  };
  const wc = { isDestroyed: () => false };
  return { state, Notification, win, wc };
});
vi.mock('electron', () => ({
  Notification: electron.Notification,
  BrowserWindow: { getFocusedWindow: () => electron.state.focused, fromWebContents: () => electron.win },
  webContents: { fromId: () => electron.wc },
  app: { on: (name: string, fn: () => void) => electron.state.handlers.set(name, fn), once: () => {}, focus: () => {} },
}));

import { startDesktopAlerts } from '../src/main/system-notifications-desktop';
import { ALERT_BATCH_MS } from '../src/main/system-notifications';
import { IPC } from '../src/shared/backend-contract';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alerts-'));
  electron.state.focused = null;
  electron.state.notes.length = 0;
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

function start() {
  const replyScreens = { ended: (_id: string, _kind: 'reply') => {}, moved: () => {} };
  let showing: string | null = null;
  startDesktopAlerts({
    userData: dir,
    runtime: {
      records: { summary: () => null, addSummaryListener: () => () => {} },
      replyAttention: { screensShowing: (id: string) => (id === showing ? [1] : []) },
      replyScreens,
    } as any,
    sessionManager: { getSession: () => ({ name: 'Taxes' }), on: () => {} },
    windows: { getOwner: () => 1, getLastFocusedMainId: () => 1, getKind: () => 'main' },
    buddySession: () => null,
    mainWindow: () => null,
  });
  return { replyScreens, show: (id: string | null) => { showing = id; replyScreens.moved(); } };
}

describe('desktop computer alerts', () => {
  it('draws a silent alert, and a click brings the window forward on that chat', () => {
    const t = start();
    t.replyScreens.ended('a', 'reply');
    vi.advanceTimersByTime(ALERT_BATCH_MS);
    const [note] = electron.state.notes;
    expect(note.options).toEqual({ title: 'Taxes', body: 'Reply finished', silent: true });
    expect(note.show).toHaveBeenCalled();
    electron.win.isMinimized.mockReturnValueOnce(true);
    note.handlers.get('click')!();
    expect(electron.win.restore).toHaveBeenCalled();
    expect(electron.win.focus).toHaveBeenCalled();
    expect(electron.win.webContents.send).toHaveBeenCalledWith(IPC.SESSION_FOCUS_REQUEST, 'a');
  });

  it('takes the alert down when the person switches to that chat inside YouCoded', () => {
    electron.state.focused = electron.win; // in the app, on another chat
    const t = start();
    t.show('b');
    t.replyScreens.ended('a', 'reply');
    vi.advanceTimersByTime(ALERT_BATCH_MS);
    const [note] = electron.state.notes;
    expect(note.close).not.toHaveBeenCalled();
    t.show('a');
    expect(note.close).toHaveBeenCalled();
  });
});
