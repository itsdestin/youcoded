// @vitest-environment jsdom
// Words typed here for a chat that left before they went: listed on its watched tab, and each goes, returns to the box or is forgotten only when the person says.
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConversationQueueActions } from '../src/renderer/state/conversation-queue-actions';
import { useUnsentQueued } from '../src/renderer/state/unsent-here';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { RESTORE_UNSENT_EVENT } from '../src/renderer/state/submit-outgoing';

afterEach(() => { cleanup(); resetWatchStates(); delete (window as any).claude; });

async function rig(state: string, provider = 'claude') {
  let rows = [{ id: 'm1', content: 'the words', text: 'the words', attachments: ['/tmp/a.png'], timestamp: 1 }];
  const unsent = vi.fn(async (r: { drop?: string }) => { if (r.drop) rows = rows.filter((x) => x.id !== r.drop); return rows; });
  const action = vi.fn(async () => ({ status: 'rejected', message: 'x' }));
  (window as any).claude = { mesh: { unsent }, session: { queue: { action }, sendInput: vi.fn() }, on: {} };
  applyWatchState({ sessionId: 's1', hostDevice: 'lap', version: 'aa11', state });
  const view = renderHook(() => useUnsentQueued('s1'));
  await waitFor(() => expect(view.result.current).toHaveLength(1));
  const actions = createConversationQueueActions({ provider: () => provider, composer: () => null, session: () => undefined, dispatch: vi.fn(), toast: vi.fn() });
  return { view, unsent, action, actions, id: view.result.current[0].queueId };
}

describe('unsent messages on a watched chat', () => {
  it('are listed with their words and files', async () => {
    const t = await rig('live');
    expect(t.view.result.current[0]).toMatchObject({ content: 'the words', attachments: ['/tmp/a.png'], paused: true, status: 'waiting' });
  });
  it('Delete forgets one and sends nothing', async () => {
    const t = await rig('live');
    await t.actions.cancel('s1', t.id);
    await waitFor(() => expect(t.view.result.current).toHaveLength(0));
    expect(t.action).not.toHaveBeenCalled();
  });
  it('Edit hands the words and files to the box and only then forgets it; a full box keeps it', async () => {
    const t = await rig('live');
    await t.actions.edit('s1', t.id, 'the words');
    expect(t.view.result.current).toHaveLength(1);
    const got: unknown[] = [];
    const take = (e: Event) => { const d = (e as CustomEvent).detail; got.push([d.text, d.paths]); d.restored = true; };
    window.addEventListener(RESTORE_UNSENT_EVENT, take);
    await t.actions.edit('s1', t.id, 'the words');
    window.removeEventListener(RESTORE_UNSENT_EVENT, take);
    expect(got).toEqual([['the words', ['/tmp/a.png']]]);
    await waitFor(() => expect(t.view.result.current).toHaveLength(0));
  });
  it('Send now while the other device is away keeps it', async () => {
    const t = await rig('host-offline');
    await t.actions.sendNow('s1', t.id);
    expect(t.action).not.toHaveBeenCalled();
    expect(t.view.result.current).toHaveLength(1);
  });
  it('Send now with the other device there sends those words and forgets the row', async () => {
    const t = await rig('live');
    await t.actions.sendNow('s1', t.id);
    await waitFor(() => expect(t.action).toHaveBeenCalled());
    await waitFor(() => expect(t.view.result.current).toHaveLength(0));
  });
  it('Send now in an Antigravity chat never takes Claude Code\'s way of sending', async () => {
    const t = await rig('live', 'antigravity');
    await t.actions.sendNow('s1', t.id);
    expect((window as any).claude.session.sendInput).not.toHaveBeenCalled();
    expect(t.action).not.toHaveBeenCalled();
  });
});
