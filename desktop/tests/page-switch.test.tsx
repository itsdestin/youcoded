// @vitest-environment jsdom
// What one page leaves behind must not show on, or block, the next one.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { usePageAssistant } from '../src/renderer/components/pages/use-page-assistant';
import { PageUpdateBanner, useKeepPending } from '../src/renderer/components/pages/sharing/PageUpdates';
import { pageAutomationStates } from '../src/renderer/components/pages/page-automations-host';
import type { PageSummary } from '../src/shared/pages-types';
import type { AutomationSummary } from '../src/shared/automation-types';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as unknown as { claude?: unknown }).claude; });

describe('switching pages with the page chat open', () => {
  it('starts the next page’s own chat', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const create = vi.fn(async (a: { pageId?: string }) => ({ id: `chat-of-${a.pageId}` }));
    (window as unknown as { claude: unknown }).claude = { session: { create, browse: async () => [] }, defaults: { get: async () => ({}) }, pages: { assistantChats: async () => [] } };
    // The same trigger PageHost uses: open the chat when the chat is up and the page changes.
    const { result, rerender } = renderHook(({ id }: { id: string }) => {
      const a = usePageAssistant({ id, name: id, home: { kind: 'personal' } } as PageSummary);
      const open = useRef(a.open);
      open.current = a.open;
      useEffect(() => { void open.current(); }, [id]);
      return a;
    }, { initialProps: { id: 'switch-a' } });
    await waitFor(() => expect(result.current.sessionId).toBe('chat-of-switch-a'));
    await act(async () => { rerender({ id: 'switch-b' }); });
    await waitFor(() => expect(result.current.sessionId).toBe('chat-of-switch-b'));
  });
});

describe('the update notice on the next page', () => {
  it('does not carry the last page’s error over', async () => {
    const list = ['one', 'two'].map((p) => ({ pageId: `personal:${p}`, contentId: 'sha256:n', changed: false }));
    (window as unknown as { claude: unknown }).claude = { pageShare: { updates: async () => list, onUpdateChanged: () => () => {}, updateApply: async () => ({ ok: false, code: 'X', message: 'The first page could not be updated.' }) } };
    const view = render(<PageUpdateBanner pageId="personal:one" name="One" onKeepChanges={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    await screen.findByText('The first page could not be updated.');
    view.rerender(<PageUpdateBanner pageId="personal:two" name="Two" onKeepChanges={() => {}} />);
    await screen.findByText('A new version of Two is available.');
    expect(screen.queryByText('The first page could not be updated.')).toBeNull();
  });
});

describe('the keep-my-changes controls', () => {
  const bridge = (pending: () => Promise<unknown>) => { (window as unknown as { claude: unknown }).claude = { pageShare: { keepChanges: pending } }; };

  it('stay up while the computer is asked again, after "Update and keep my changes"', async () => {
    bridge(() => new Promise(() => {}));
    const { result, rerender } = renderHook(({ bump }) => useKeepPending('personal:one', bump), { initialProps: { bump: 0 } });
    act(() => { result.current[1](true); });
    rerender({ bump: 1 });
    expect(result.current[0]).toBe(true);
  });

  it('never show on the next page, and a late press from the last page does not take the next page’s down', async () => {
    bridge(async () => ({ ok: true, pending: true }));
    const { result, rerender } = renderHook(({ id }) => useKeepPending(id, 0), { initialProps: { id: 'personal:one' } });
    await waitFor(() => expect(result.current[0]).toBe(true));
    const doneOnOne = result.current[1];
    bridge(() => new Promise(() => {}));
    rerender({ id: 'personal:two' });
    expect(result.current[0]).toBe(false);
    act(() => { result.current[1](true); });
    act(() => { doneOnOne(false); });
    expect(result.current[0]).toBe(true);
  });
});

describe('a page’s automation button', () => {
  it('still says running when a skipped start became the newest line', () => {
    const job = { id: 'j', name: 'J', links: [{ kind: 'page', id: 'p', name: 'P' }], going: true, lastRun: { id: 'r', when: '', outcome: 'skipped', summary: '', tokens: 0, seconds: 0 } } as unknown as AutomationSummary;
    expect(pageAutomationStates([job], 'p')).toEqual([{ id: 'j', name: 'J', state: 'running' }]);
  });
});
