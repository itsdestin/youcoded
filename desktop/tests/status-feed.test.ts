// What one status push carries for a session, and that a half-written file never blanks a chip.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const h = vi.hoisted(() => ({ build: null as null | (() => Promise<any>) }));
vi.mock('electron', () => ({ webContents: { fromId: () => null } }));
vi.mock('../src/main/status-push-gate', () => ({
  startStatusPushGate: (o: { build: () => Promise<any> }) => { h.build = o.build; return { push: vi.fn(), stop: vi.fn(), handTo: vi.fn(), hasAudience: () => false }; },
}));
vi.mock('../src/main/session-summary-push', () => ({
  SESSION_SUMMARY_CHANNEL: 'session:summary',
  startSessionSummaryPush: () => ({ push: vi.fn(), resend: vi.fn(), notify: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../src/main/update-service', () => ({
  getUpdateService: () => ({ getUpdateStatus: () => null, fetchLatestRelease: async () => {}, onStatusChange: () => () => {} }),
}));
vi.mock('../src/main/sync-state', () => ({ setSyncHealthGate: vi.fn(), getCopyingBackendIds: async () => [] }));
vi.mock('../src/main/sync-spaces/service', () => ({
  getLastSyncByDevice: () => ({}), getSelfLastSyncEpochMs: () => null, isSyncSpacesSyncing: () => false,
}));

import { createStatusFeed } from '../src/main/status-feed';

describe('createStatusFeed', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'status-feed-'));
    fs.mkdirSync(path.join(home, '.claude'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });

  it('keeps the last value while a file is unreadable, and forgets an ended session', async () => {
    const feed = createStatusFeed({
      sessionIdMap: new Map([['desk', 'claude']]),
      sessionManager: { getSession: () => undefined } as any,
      runtime: { chatgptAuth: null, agy: { usageForStatus: () => null, notice: async () => null }, records: { onSummaryChange: () => {} } } as any,
      mainWindow: {} as any,
      send: vi.fn(),
    });
    const context = path.join(home, '.claude', '.context-claude');
    fs.writeFileSync(context, '42');
    feed.noteAttention('desk', 'stuck');
    expect(await h.build!()).toMatchObject({ contextMap: { desk: 42 }, attentionMap: { desk: 'stuck' } });
    fs.writeFileSync(context, ''); // caught between truncate and write
    expect((await h.build!()).contextMap).toEqual({ desk: 42 });
    feed.forget('desk');
    const after = await h.build!();
    expect(after.contextMap).toEqual({});
    expect(after.attentionMap).toEqual({});
  });
});
