// After "Locate folder" a project's conversations are still its own: a chat stored here counts under the folder the project has now, not the one its file is filed under.
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../src/main/session-browser', async (real) => ({ ...(await real<object>()), listPastSessions: async () => h.rows }));
vi.mock('../src/main/mesh/active', async (real) => ({ ...(await real<object>()), activeMeshUi: () => ({ localFolder: async (p: string) => (p === '/old/projL' ? '/new/projL-back' : p), chatFacts: async () => null }) }));

import { pastChatsByProject } from '../src/main/mesh-lists';
import { ccProjectSlug } from '../src/main/slug-encoding';

describe('chats of a project that was found in another folder', () => {
  it('count under the new folder; a chat of an unmoved project keeps the folder its file is in', async () => {
    const row = (sessionId: string, projectPath: string) => ({ sessionId, projectPath, projectSlug: `filed-${sessionId}`, lastModified: 1, mesh: { runtime: 'claude-code', transcriptHere: true } });
    h.rows = [row('a', '/old/projL'), row('b', '/other/place')];
    const got = await pastChatsByProject();
    expect(Object.fromEntries(got.map((x) => [x.row.sessionId, x.slug]))).toEqual({ a: ccProjectSlug('/new/projL-back'), b: 'filed-b' });
  });
});
