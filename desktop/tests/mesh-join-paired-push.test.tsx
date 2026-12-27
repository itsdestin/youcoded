// @vitest-environment jsdom
// "Am I paired?" follows what the computer pushes: asked once, a screen open while pairing finished kept the old answer until a restart.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useMeshPaired } from '../src/renderer/components/mesh/use-mesh-paired';

afterEach(() => { cleanup(); delete (window as any).claude; });
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

describe('useMeshPaired', () => {
  it('turns true when pairing finishes while the screen is open', async () => {
    let push: (s: unknown) => void = () => {};
    (window as any).claude = { mesh: { state: async () => ({ on: true, inSet: false }), onStateChanged: (cb: (s: unknown) => void) => { push = cb; return () => {}; } } };
    const view = renderHook(() => useMeshPaired());
    await flush();
    expect(view.result.current).toBe(false);
    act(() => push({ on: true, inSet: true, devices: [{ isThis: true }, { isThis: false }] }));
    expect(view.result.current).toBe(true);
  });
});
