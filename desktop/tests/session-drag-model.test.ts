// Which mechanism drags a session pill out of its window is chosen from host facts, and the session id
// rides in the payload under a private MIME type (how "is this drag ours" is answered mid-drag). On
// Linux/Wayland screen coordinates are all zero, but the in-strip pointer path must stay. That preload
// reports facts only is the ast-grep rule preload-no-drag-model-decision.
import { describe, it, expect } from 'vitest';
import {
  chooseTearOffModel,
  SESSION_DRAG_MIME,
  dragCarriesSession,
  writeSessionDrag,
  readSessionDrag,
  beginLocalSessionDrag,
  endLocalSessionDrag,
  localSessionDrag,
} from '../src/renderer/session-drag-model';

describe('chooseTearOffModel', () => {
  it('lets the browser own the gesture on Linux + Wayland, where coordinates are all zero', () => {
    expect(chooseTearOffModel({ platform: 'linux', wayland: true })).toBe('html-drag');
  });

  it('keeps the live tear-off everywhere it actually works', () => {
    expect(chooseTearOffModel({ platform: 'win32', wayland: false })).toBe('live-window');
    expect(chooseTearOffModel({ platform: 'darwin', wayland: false })).toBe('live-window');
    // Linux on X11 can read and set window positions, so it keeps the animation.
    expect(chooseTearOffModel({ platform: 'linux', wayland: false })).toBe('live-window');
  });

  it('falls back to the live tear-off where nothing is reported', () => {
    // Browser tab, Android, workbench: single-window surfaces where the strip's
    // cross-window paths are inert either way.
    expect(chooseTearOffModel(null)).toBe('live-window');
    expect(chooseTearOffModel(undefined)).toBe('live-window');
  });
});

/** jsdom has no DataTransfer; this is what the real one does with types/data. */
function fakeTransfer() {
  const data = new Map<string, string>();
  return {
    get types() { return Array.from(data.keys()); },
    setData: (t: string, v: string) => { data.set(t, v); },
    getData: (t: string) => data.get(t) ?? '',
  };
}

describe('the drag payload', () => {
  it('round-trips a session id through the private MIME type', () => {
    const dt = fakeTransfer();
    writeSessionDrag(dt, '9f1c0b6e-1c2d-4a3b-9e8f-0a1b2c3d4e5f');
    expect(dt.types).toEqual([SESSION_DRAG_MIME]);
    expect(dragCarriesSession(dt)).toBe(true);
    expect(readSessionDrag(dt)).toBe('9f1c0b6e-1c2d-4a3b-9e8f-0a1b2c3d4e5f');
  });

  it('is recognisable mid-drag from types alone, before the value is readable', () => {
    // The browser withholds getData until the drop; types are visible throughout.
    expect(dragCarriesSession({ types: [SESSION_DRAG_MIME] })).toBe(true);
  });

  it('refuses anything that is not one of ours, so a real file drop is not eaten', () => {
    expect(dragCarriesSession({ types: ['Files'] })).toBe(false);
    expect(dragCarriesSession({ types: ['text/plain', 'text/uri-list'] })).toBe(false);
    expect(dragCarriesSession({ types: [] })).toBe(false);
    expect(dragCarriesSession(null)).toBe(false);
    expect(readSessionDrag({ types: ['Files'], getData: () => 'x' })).toBeNull();
    // Ours by type but empty: still not a session.
    expect(readSessionDrag({ types: [SESSION_DRAG_MIME], getData: () => '' })).toBeNull();
  });
});

describe('the drag this window started', () => {
  it('is visible while in flight and gone after', () => {
    expect(localSessionDrag()).toBeNull();
    beginLocalSessionDrag({ sessionId: 'a', lone: false });
    expect(localSessionDrag()).toEqual({ sessionId: 'a', lone: false });
    endLocalSessionDrag();
    expect(localSessionDrag()).toBeNull();
  });
});
