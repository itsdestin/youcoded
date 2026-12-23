import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/main/session-browser', () => ({
  listPastSessions: vi.fn(async () => ([
    { sessionId: 'a', name: 'A', projectSlug: '-home-u-proj', projectPath: '/home/u/proj', lastModified: 2, size: 999 },
    { sessionId: 'n', name: 'N', projectSlug: '-home-u-my_app.v2', projectPath: '/home/u/my_app.v2', lastModified: 2, size: 9, provider: 'native' },
    { sessionId: 'c', name: 'C', projectSlug: '-home-u-my-app-v2', projectPath: '/home/u/my_app.v2', lastModified: 2, size: 9, provider: 'claude' },
    { sessionId: 'w', name: 'W', projectSlug: 'C--Users-u-my_app', projectPath: 'C:\\Users\\u\\my_app', lastModified: 2, size: 9, provider: 'native' },
    { sessionId: 'b', name: 'B', projectSlug: '-home-u-other', projectPath: '/home/u/other', lastModified: 1, size: 999 },
  ])),
}));

import { listProjectConversations } from '../src/main/project-conversations';

describe('listProjectConversations', () => {
  it('keeps only sessions whose slug matches the project path', async () => {
    const res = await listProjectConversations('/home/u/proj');
    expect(res.map(s => s.sessionId)).toEqual(['a']);
  });

  it('finds both kinds of chat in a folder with a dot or underscore, whose stores name it differently', async () => {
    expect((await listProjectConversations('/home/u/my_app.v2')).map(s => s.sessionId)).toEqual(['n', 'c']);
    expect((await listProjectConversations('c:/Users/u/my_app')).map(s => s.sessionId)).toEqual(['w']);
  });
});
