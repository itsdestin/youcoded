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

describe('a page left before its chats were listed', () => {
  it('starts no chat for it and shows none on the next page', async () => {
    const create = bridge([]);
    let listed!: (v: PageAssistantChat[]) => void;
    (window as unknown as { claude: { pages: unknown } }).claude.pages = { assistantChats: () => new Promise<PageAssistantChat[]>((r) => { listed = r; }) };
    const { result, rerender } = renderHook(({ id }) => usePageAssistant(page(id)), { initialProps: { id: 'p-first' } });
    let opening!: Promise<void>;
    act(() => { opening = result.current.open(); });
    rerender({ id: 'p-second' });
    await act(async () => { listed([]); await opening; });
    expect(create).not.toHaveBeenCalled();
    expect(result.current.sessionId).toBeNull();
  });

  it('asked twice while the list is on its way starts one chat', async () => {
    const create = bridge([]);
    const waiting: Array<(v: PageAssistantChat[]) => void> = [];
    (window as unknown as { claude: { pages: unknown } }).claude.pages = { assistantChats: () => new Promise<PageAssistantChat[]>((r) => { waiting.push(r); }) };
    const { result } = renderHook(() => usePageAssistant(page('p-twice')));
    let first!: Promise<void>; let second!: Promise<void>;
    act(() => { first = result.current.open(); });
    act(() => { second = result.current.open(); });
    await act(async () => { waiting.forEach((r) => r([])); await first; await second; });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
