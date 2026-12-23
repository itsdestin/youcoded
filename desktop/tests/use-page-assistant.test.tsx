// @vitest-environment jsdom
// Which chat a page's assistant starts or reopens, for a person whose default assistant is Antigravity.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { usePageAssistant } from '../src/renderer/components/pages/use-page-assistant';
import type { PageAssistantChat, PageSummary } from '../src/shared/pages-types';

const page = (id: string): PageSummary => ({ id, name: 'Money', home: { kind: 'personal' } } as PageSummary);

function bridge(chats: PageAssistantChat[]) {
  const create = vi.fn(async (_args: Record<string, unknown>) => ({ id: 'started' }));
  (window as unknown as { claude: unknown }).claude = {
    session: { create, browse: async () => [] },
    defaults: { get: async () => ({ model: 'sonnet', skipPermissions: false }) },
    pages: { assistantChats: async () => chats },
    lease: { query: async () => ({ held: false }) },
  };
  return create;
}

// The one key the hook reads: which assistant the person picked as their default.
const saved = new Map<string, string>();
beforeEach(() => vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); } }));
afterEach(() => { cleanup(); saved.clear(); vi.unstubAllGlobals(); delete (window as unknown as { claude?: unknown }).claude; });

describe('a page’s assistant for someone who uses Antigravity', () => {
  it('starts a new chat without Claude’s model name', async () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    const create = bridge([]);
    const { result } = renderHook(() => usePageAssistant(page('p-new')));
    await act(() => result.current.open());
    expect(create.mock.calls[0][0]).toMatchObject({ provider: 'antigravity', pageId: 'p-new' });
    expect(create.mock.calls[0][0].model).toBeUndefined();
  });

  it('reopens the page’s last Antigravity chat beside the page, not a new one', async () => {
    const create = bridge([{ pageId: 'p-old', conversationId: 'agy-chat', live: false, provider: 'antigravity', cwd: '/w', startedAt: 1, usedAt: 2 }]);
    const { result } = renderHook(() => usePageAssistant(page('p-old')));
    await act(() => result.current.open());
    expect(create.mock.calls[0][0]).toMatchObject({ provider: 'antigravity', resumeSessionId: 'agy-chat', cwd: '/w', pageId: 'p-old' });
    expect(create.mock.calls[0][0].model).toBeUndefined();
    expect(result.current.sessionId).toBe('started');
  });
});
