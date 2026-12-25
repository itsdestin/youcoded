// @vitest-environment jsdom
// The header's controls animate their width on a chat switch, so the strip is told a new room on every frame. A room
// that changes which tabs show nothing must not redraw the strip, and a hover peek must still read the newest room.
import { useRef } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePackedRow } from '../src/renderer/components/header/use-pill-packing';
import type { PackResult } from '../src/renderer/components/header/pack-sessions';

vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ themeApplied: 0 }) }));

const sessions = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }] as any[];
const metrics = new Map(sessions.map((s) => [s.id, { nameWidth: 80, expandedWidth: 120 }])) as any;
const measurementsOf = () => sessions.map((s) => ({ id: s.id, expandedWidth: 120, collapsedWidth: 20 }));

describe('usePackedRow', () => {
  let resize: () => void;
  let original: typeof ResizeObserver;
  let width = 240;
  const bar = document.createElement('div');
  const wrapper = document.createElement('div');
  wrapper.appendChild(bar);
  Object.defineProperty(wrapper, 'clientWidth', { get: () => width });
  beforeEach(() => {
    width = 240;
    original = (globalThis as any).ResizeObserver;
    (globalThis as any).ResizeObserver = class { constructor(cb: () => void) { resize = cb; } observe() {} disconnect() {} };
  });
  afterEach(() => { (globalThis as any).ResizeObserver = original; });

  function setup() {
    const renders = { n: 0 };
    const hook = renderHook(({ hoveredId }: { hoveredId: string | null }) => {
      renders.n++;
      const packRef = useRef<PackResult>({ expanded: new Set(), collapsed: [], overflow: [], pillBudget: 0 });
      return usePackedRow({
        sessions, activeSessionId: 'a', metrics, measurementsOf, pillBarRef: { current: bar }, packRef,
        frozenPackRef: { current: null }, dragId: null, dragLeft: null, postDropHold: false, hoveredId,
      });
    }, { initialProps: { hoveredId: null as string | null } });
    const to = (w: number) => act(() => { width = w; resize(); });
    return { hook, renders, to };
  }

  it('does not redraw while only the room changes, and a peek then opens into the newest room', () => {
    const { hook, renders, to } = setup();
    expect([...hook.result.current.displayPack.expanded]).toEqual(['a']);
    const roomAt240 = hook.result.current.peekRoom;
    to(239); // React renders once more after a state change before it bails out on its own
    const before = renders.n;
    for (let w = 238; w >= 230; w--) to(w);
    expect(renders.n).toBe(before);
    hook.rerender({ hoveredId: 'b' });
    expect(hook.result.current.peekRoom).toBe(roomAt240 - 10);
  });

  it('keeps an open peek following the room', () => {
    const { hook, to } = setup();
    hook.rerender({ hoveredId: 'b' });
    const open = hook.result.current.peekRoom;
    to(220);
    expect(hook.result.current.peekRoom).toBe(open - 20);
  });
});
