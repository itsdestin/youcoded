// @vitest-environment jsdom
// The phone app installs window.claude AFTER the screen's modules load, and some of them subscribe to watch states while loading. That early, bridge-less subscribe must not stop later ones from listening (the chip read "This phone" for a laptop's chat).
import { describe, expect, it } from 'vitest';
import { getWatchState, onLateDelivered } from '../src/renderer/state/watch-state';

describe('watch states on a screen whose bridge arrives late', () => {
  it('still listens once the bridge is there', () => {
    delete (window as any).claude;
    onLateDelivered(() => {});   // as submit-outgoing.ts does at load
    let push: (e: unknown) => void = () => {};
    (window as any).claude = { session: { onWatchState: (cb: (e: unknown) => void) => { push = cb; } } };
    onLateDelivered(() => {});   // any later subscriber (the chip, the app)
    push({ sessionId: 's1', hostDevice: 'aa', version: 'v', state: 'live' });
    expect(getWatchState('s1')?.hostDevice).toBe('aa');
  });
});
