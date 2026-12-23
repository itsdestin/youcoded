// Two-computer run 13: the engine tells a window that lost a chat to a move which tab now shows it. The desktop preload dropped the third argument of `session:destroyed`
// ("a desktop window never receives it"), so the window never carried the typed text and stayed on the moved chat's tab. Runs the preload as built (helpers/preload-vm).
// A move now has its OWN event (`session:handed-over`: old tab, new tab), because the third value of session:destroyed means the DESKTOP's focus for a phone or the web.
import { describe, expect, it } from 'vitest';
import { bootPreload } from './helpers/preload-vm';
import { tabNamedByDestroy } from '../src/renderer/state/hand-over-follow';

describe('the preload\'s move events', () => {
  it('session:destroyed hands the renderer the id, the exit code AND the tab named with it (a watch tab replaced by this device\'s own session)', () => {
    const { claude: api, ipc } = bootPreload();
    const got: unknown[][] = [];
    api.on.sessionDestroyed((...a: unknown[]) => got.push(a));
    ipc.emit('session:destroyed', {}, 'old-tab', 0, 'new-tab', true, 'claude-code:c1');
    // (the last two: the end is a hand-over, and which chat moved; App.tsx keeps the old tab on screen with them)
    expect(got).toEqual([['old-tab', 0, 'new-tab', true, 'claude-code:c1']]);
  });
  it('session:handed-over hands the renderer the old tab and the tab that shows the chat now', () => {
    const { claude: api, ipc } = bootPreload();
    const got: unknown[][] = [];
    api.on.sessionHandedOver((...a: unknown[]) => got.push(a));
    ipc.emit('session:handed-over', {}, 'old-tab', 'new-watch-tab');
    expect(got).toEqual([['old-tab', 'new-watch-tab']]);
  });
});

describe('what a session:destroyed third value means', () => {
  it('a replacement tab on a computer\'s own window; the desktop\'s focus (nothing to do with a move) on a phone or the web', () => {
    expect(tabNamedByDestroy(false, 'new-tab')).toBe('new-tab');
    expect(tabNamedByDestroy(false, undefined)).toBeNull();
    expect(tabNamedByDestroy(true, 'desktop-focus')).toBeNull();
  });
});
