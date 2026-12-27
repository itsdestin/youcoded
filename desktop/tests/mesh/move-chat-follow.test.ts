// What happens after the person confirms "Move to <device>": the chat must end up shown on the other device even though the move removes this window's own chat view (and the popup with it).
import { describe, expect, it, vi } from 'vitest';
import { followMove, type FollowMoveDeps } from '../../src/renderer/components/mesh/MoveChat';

function deps(o: Partial<FollowMoveDeps> & { shownAfterMove?: boolean } = {}) {
  let shown = true;
  const d = {
    // the engine's move ends this window's chat, so the popup is gone by the time its answer comes back
    moveChat: vi.fn(async () => { shown = o.shownAfterMove ?? false; return { ok: true as const, chatId: 'claude-code:abc' }; }),
    openChat: vi.fn(async () => ({ ok: true as const, sessionId: 'watch-7' })),
    carryDraft: vi.fn(),
    destroyOld: vi.fn(), shown: () => shown, gapMs: 1,
    onMoveFailed: vi.fn(), onOpenFailed: vi.fn(), onDone: vi.fn(),
    ...o,
  } satisfies FollowMoveDeps;
  return d;
}

describe('a typed-but-unsent draft on a move away (run 10)', () => {
  it('goes with the chat to its new view BEFORE the old tab is closed, and nothing is sent', async () => {
    const order: string[] = [];
    const d = deps({ carryDraft: vi.fn(() => { order.push('carry'); }), destroyOld: vi.fn(() => { order.push('destroy'); }) });
    await followMove(d);
    expect(d.carryDraft).toHaveBeenCalledWith('watch-7');
    expect(order).toEqual(['carry', 'destroy']);
  });
  it('stays where it is when the chat could not be opened (the old tab is not closed either)', async () => {
    const d = deps({ openChat: vi.fn(async () => ({ ok: false as const, reason: 'something-else' })) });
    await followMove(d);
    expect(d.carryDraft).not.toHaveBeenCalled();
    expect(d.destroyOld).not.toHaveBeenCalled();
  });
});

describe('following a move', () => {
  // a built-in chat keeps one id on every computer, so the new view IS the old tab; and two presses at once let the app's own open get there first
  it.each([['the new view has the old tab\'s id', async () => ({ ok: true as const, sessionId: 'chat-1' })], ['a tab of the chat is already there', async () => ({ ok: false as const, reason: 'id-clash' })]])('closes nothing when %s', async (_n, openChat) => {
    const d = deps({ openChat: vi.fn(openChat), oldSessionId: 'chat-1' });
    await followMove(d);
    expect(d.destroyOld).not.toHaveBeenCalled();
    expect(d.onOpenFailed).not.toHaveBeenCalled();
  });
  it('opens the chat on the other device and closes the old copy even when the popup is already gone', async () => {
    const d = deps();
    await followMove(d);
    expect(d.openChat).toHaveBeenCalledWith('claude-code:abc');
    expect(d.destroyOld).toHaveBeenCalledTimes(1);
    expect(d.onDone).not.toHaveBeenCalled(); // nothing to close: the popup is not on screen
  });
  it('closes the popup when it is still there', async () => {
    const d = deps({ shownAfterMove: true });
    await followMove(d);
    expect(d.onDone).toHaveBeenCalledTimes(1);
  });
  it('asks again while the engine still names this device as the host, then opens', async () => {
    let n = 0;
    const d = deps({ openChat: vi.fn(async () => (++n < 3 ? { ok: false as const, reason: 'runs-here' } : { ok: true as const })) });
    await followMove(d);
    expect(d.openChat).toHaveBeenCalledTimes(3);
    expect(d.destroyOld).toHaveBeenCalledTimes(1);
  });
  it('keeps asking while the new device is still starting the chat (it answers host-offline or not-hosted first), then opens', async () => {
    let n = 0;
    const d = deps({ openChat: vi.fn(async () => (++n === 1 ? { ok: false as const, reason: 'host-offline' } : n === 2 ? { ok: false as const, reason: 'not-hosted' } : { ok: true as const })) });
    await followMove(d);
    expect(d.openChat).toHaveBeenCalledTimes(3);
    expect(d.destroyOld).toHaveBeenCalledTimes(1);
    expect(d.onOpenFailed).not.toHaveBeenCalled();
  });
  it('Y3: keeps asking while the other device has not yet announced its copy (copy-not-here-yet), then opens', async () => {
    let n = 0;
    const d = deps({ openChat: vi.fn(async () => (++n < 3 ? { ok: false as const, reason: 'copy-not-here-yet' } : { ok: true as const })) });
    await followMove(d);
    expect(d.openChat).toHaveBeenCalledTimes(3);
    expect(d.destroyOld).toHaveBeenCalledTimes(1);
    expect(d.onOpenFailed).not.toHaveBeenCalled();
  });
  it('stops asking, and opens and closes nothing, once the move was cancelled (popup dropped or a newer move started)', async () => {
    let stop = false;
    const d = deps({ cancelled: () => stop, openChat: vi.fn(async () => { stop = true; return { ok: false as const, reason: 'host-offline' }; }) });
    await followMove(d);
    expect(d.openChat).toHaveBeenCalledTimes(1);
    expect(d.destroyOld).not.toHaveBeenCalled();
    expect(d.onOpenFailed).not.toHaveBeenCalled();
  });
  it('keeps the old copy and says so when the chat will not open, with or without the popup', async () => {
    const gone = deps({ openChat: vi.fn(async () => ({ ok: false as const, reason: 'device-offline' })) });
    await followMove(gone);
    expect(gone.destroyOld).not.toHaveBeenCalled();
    expect(gone.onOpenFailed).toHaveBeenCalledWith('claude-code:abc', false);
    const here = deps({ shownAfterMove: true, openChat: vi.fn(async () => ({ ok: false as const, reason: 'device-offline' })) });
    await followMove(here);
    expect(here.onOpenFailed).toHaveBeenCalledWith('claude-code:abc', true);
  });
  it('names a refused move in the popup and opens nothing', async () => {
    const d = deps({ shownAfterMove: true, moveChat: vi.fn(async () => ({ ok: false as const, failure: { reason: 'reply-running' as const } })) });
    await followMove(d);
    expect(d.onMoveFailed).toHaveBeenCalledWith({ reason: 'reply-running' });
    expect(d.openChat).not.toHaveBeenCalled();
  });
});
