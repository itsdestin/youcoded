// After the switch to the Mesh (old chat sync off), the conversation store is still filled from the chats on this device (names, records, list entries), and nothing is copied into the Personal space.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({ reconcile: vi.fn((_o: any) => Promise.resolve(0)), mirrorCalls: [] as string[] }));
vi.mock('../src/main/conversations/conversation-store', () => ({ createConversationStore: (root: string) => ({ root: () => root, list: async () => [], get: async () => null, upsert: async () => ({ id: 'x' }) }) }));
vi.mock('../src/main/conversations/reconciler', () => ({ reconcile: (o: any) => h.reconcile(o) }));
vi.mock('../src/main/sync-spaces/service', () => ({
  onSyncSpacesEvent: () => () => undefined, syncSpacesSyncNow: async () => ({ ok: true }), syncSpacesSyncNowAwaited: async () => undefined,
  getManagedRoots: () => ({ personalRoot: '/nonexistent/Personal', listProjects: () => [] }),
}));
vi.mock('../src/main/saved-folders', () => ({ readFolders: () => [] }));

describe('the conversation store after old chat sync is switched off', () => {
  it('the reconciler still runs (it fills the store from this device\'s chats) but copies nothing into the Personal space', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-off-'));
    try {
      vi.resetModules();
      (await import('../src/main/conversations/old-sync-flag')).setOldChatSyncOff(true);
      const mirror = await import('../src/main/conversations/transcript-mirror');
      const local = path.join(tmp, 'a.jsonl'); fs.writeFileSync(local, '{"type":"user"}\n');
      const dest = path.join(tmp, 'space', 'a.jsonl');
      const svc = await import('../src/main/conversations/service');
      await svc.startConversationStore({ conversationsRoot: path.join(tmp, 'C'), projectsDir: path.join(tmp, 'p'), topicsDir: path.join(tmp, 't'), device: 'd' });
      await vi.waitFor(() => expect(h.reconcile).toHaveBeenCalled());
      expect(await mirror.mirrorIn({ localJsonlPath: local, spaceTranscriptPath: dest })).toEqual({ copied: false });
      expect(fs.existsSync(dest)).toBe(false);
      await svc.stopConversationStore?.();
    } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
  });
});
