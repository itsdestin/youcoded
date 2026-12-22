// @vitest-environment jsdom
// The SVG rig that draws the buddy: poses, faces, springs and cursor-following pupils.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MascotRig, type RigMotion } from '../src/renderer/components/mascot/MascotRig';
import { POSES } from '../src/renderer/components/mascot/mascot-poses';

describe('rig animation continuity', () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('keeps decorative rig shapes click-through unless explicitly interactive', () => {
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } };
    const view = render(<MascotRig svgUrl={null} pose="idle" motionRef={motionRef} reducedEffects />);
    const shape = view.container.querySelector('svg path, svg rect, svg circle')!;
    expect(getComputedStyle(shape).pointerEvents).toBe('none');
    view.rerender(<MascotRig svgUrl={null} pose="idle" motionRef={motionRef} reducedEffects hitTestable />);
    expect(getComputedStyle(shape).pointerEvents).toBe('auto');
  });

  it('keeps the animated SVG mounted across pose changes', () => {
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } };
    const view = render(<MascotRig svgUrl={null} pose="peek-left" motionRef={motionRef} reducedEffects={false} />);
    const svg = view.container.querySelector('svg');
    expect(svg).not.toBeNull();
    view.rerender(<MascotRig svgUrl={null} pose="idle" motionRef={motionRef} reducedEffects={false} />);
    expect(view.container.querySelector('svg')).toBe(svg);
  });

  it('does not recreate the animated SVG when a docked buddy blinks', () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } };
    const view = render(<MascotRig svgUrl={null} pose="peek-left" motionRef={motionRef} reducedEffects={false} />);
    const svg = view.container.querySelector('svg');
    expect(svg).not.toBeNull();
    act(() => { vi.advanceTimersByTime(6000); });
    expect(view.container.querySelector('svg')).toBe(svg);
    expect(view.container.querySelector<SVGGElement>('#rig-face-blink')!.style.display).toBe('');
    act(() => { vi.advanceTimersByTime(120); });
    expect(view.container.querySelector('svg')).toBe(svg);
    expect(view.container.querySelector<SVGGElement>('#rig-face-blink')!.style.display).toBe('none');
  });
});

// The body must actually move: a `rig-body` pose value that applyPose or the spring loop skips changes
// nothing, and mascot-poses.test.ts only checks the pose table.
describe('body pose', () => {
  afterEach(cleanup);

  function mountLive(pose: Parameters<typeof MascotRig>[0]['pose']) {
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } as RigMotion };
    const r = render(<MascotRig svgUrl={null} pose={pose} motionRef={motionRef} reducedEffects={false} />);
    const rerender = (next: Parameters<typeof MascotRig>[0]['pose']) =>
      r.rerender(<MascotRig svgUrl={null} pose={next} motionRef={motionRef} reducedEffects={false} />);
    return { container: r.container, rerender };
  }

  function mount(pose: Parameters<typeof MascotRig>[0]['pose']) {
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } as RigMotion };
    // reducedEffects: springs and idle loops off, so the only thing writing a
    // transform is the pose itself — which is the thing under test.
    const r = render(
      <MascotRig svgUrl={null} pose={pose} motionRef={motionRef} reducedEffects />,
    );
    return r.container;
  }

  const bodyOf = (c: HTMLElement) => c.querySelector<SVGGElement>('#rig-body');

  describe('a pose that moves the body', () => {
    it('writes the body transform the pose asks for', async () => {
      const c = mount('sleep');
      await waitFor(() => expect(bodyOf(c)).toBeTruthy());
      const want = POSES.sleep.parts['rig-body']!;
      await waitFor(() => {
        const t = bodyOf(c)!.style.transform;
        expect(t).toContain(`translate(0px, ${want.ty}px)`);
        expect(t).toContain(`scale(${want.scale})`);
      });
    });

    it('moves a hat drawn beside the body WITH the body, so a sleeping dog keeps its ears on its head', async () => {
      // The hat slot moves with the sleeping body, not left floating above it.
      const c = mount('sleep');
      await waitFor(() => expect(bodyOf(c)!.style.transform).not.toBe(''));
      const hat = c.querySelector<SVGGElement>('#slot-hat')!;
      expect(bodyOf(c)!.contains(hat)).toBe(false);
      expect(hat.style.transform).toBe(bodyOf(c)!.style.transform);
    });

    it('leaves the body alone for a pose that does not ask', async () => {
      // Every pose that shipped before this existed must be byte-for-byte
      // unchanged: no rotation, no shift, no shrink, full brightness.
      const c = mount('idle');
      await waitFor(() => expect(bodyOf(c)).toBeTruthy());
      await waitFor(() => {
        expect(bodyOf(c)!.style.transform).toBe('translate(0px, 0px) rotate(0deg) scale(1)');
      });
    });

    it('holds the eyes shut for the whole sleep, not for a blink', async () => {
      const c = mount('sleep');
      await waitFor(() => expect(c.querySelector('#rig-face-shutdown')).toBeTruthy());
      await waitFor(() => {
        expect(c.querySelector<SVGGElement>('#rig-face-shutdown')!.style.display).toBe('');
        expect(c.querySelector<SVGGElement>('#rig-face-welcome')!.style.display).toBe('none');
      });
    });
  });

  describe('a pose change animates instead of teleporting', () => {
    // A pose change rebuilds the host element; springs rebuilt already at their target never animate. Asserted
    // as "not there yet", not a frame count.
    const tyOf = (c: HTMLElement) => {
      const t = c.querySelector<SVGGElement>('#rig-arm-left')!.style.transform;
      return Number(/translate\([^,]+,\s*(-?[\d.]+)px/.exec(t)?.[1] ?? NaN);
    };

    // The clock is driven, not waited on: the arm starts at its idle target, so waiting for a changed
    // transform can hang on idle sway that rounds to the same string.
    const settle = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

    it('does not put the limb at its destination on the frame the pose changes', async () => {
      vi.useFakeTimers();
      try {
        const { container, rerender } = mountLive('idle');
        await settle(300);
        expect(container.querySelector('#rig-arm-left')).toBeTruthy();

        const before = tyOf(container);
        const after = POSES['sleep'].parts['rig-arm-left']!.ty!;
        expect(before).not.toBe(after);   // the two poses must actually differ, or this proves nothing

        act(() => { rerender('sleep'); });
        // Whatever it is, it is not the destination — it is still where the springs
        // were holding it. Before the fix this read `after` exactly.
        expect(tyOf(container)).not.toBe(after);

        // …and it does arrive, so "not there yet" can never be satisfied by a limb
        // that simply never moves.
        await settle(2000);
        expect(tyOf(container)).toBeCloseTo(after, 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('and gets there in the end', async () => {
      vi.useFakeTimers();
      try {
        const { container, rerender } = mountLive('idle');
        await settle(300);
        act(() => { rerender('sleep'); });
        await settle(2000);
        expect(tyOf(container)).toBeCloseTo(POSES['sleep'].parts['rig-arm-left']!.ty!, 1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// A theme rig drawn before a face existed (`happy`, `shut-down`) must never show NO face: faces are picked
// by hiding all and showing one, so an unknown face would blank the head.

// A rig from before the new faces: the contract's originals, nothing more.
const OLD_RIG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-3 -5 30 30"><g id="rig-root">
  <g id="rig-arm-left" data-pivot="2.5 9"><rect x="1" y="9" width="3" height="4"/></g>
  <g id="rig-arm-right" data-pivot="21.5 9"><rect x="20" y="9" width="3" height="4"/></g>
  <g id="rig-body">
    <g id="rig-face-idle"><rect x="8" y="9" width="8" height="2"/></g>
    <g id="rig-face-welcome" style="display:none"><rect x="8" y="9" width="8" height="2"/></g>
    <g id="rig-face-blink" style="display:none"><rect x="8" y="9" width="8" height="1"/></g>
  </g>
</g></svg>`;

describe('a rig that predates a face', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ text: () => Promise.resolve(OLD_RIG) })));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  function mount(pose: Parameters<typeof MascotRig>[0]['pose']) {
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } as RigMotion };
    return render(
      <MascotRig svgUrl="theme-asset://old-rig.svg" pose={pose} motionRef={motionRef} reducedEffects />,
    ).container;
  }

  const shown = (c: HTMLElement) =>
    [...c.querySelectorAll<SVGGElement>('[id^="rig-face-"]')]
      .filter((el) => el.style.display !== 'none')
      .map((el) => el.id);

  it('still shows a face when the pose asks for one it has never had', async () => {
    const c = mount('sleep');   // wants `shutdown`, which this rig has no group for
    await waitFor(() => expect(c.querySelector('#rig-face-welcome')).toBeTruthy());
    await waitFor(() => expect(shown(c)).toHaveLength(1));
  });

  it('falls back to the NEAREST face it has, not just any face', async () => {
    // Sleeping is closed eyes, and `blink` is the closed-eye face every rig in
    // the contract already ships. Landing on `welcome` would leave him wide
    // awake with his arms tucked under him.
    const c = mount('sleep');
    await waitFor(() => expect(c.querySelector('#rig-face-blink')).toBeTruthy());
    await waitFor(() => expect(shown(c)).toEqual(['rig-face-blink']));
  });

  it('leaves a face the rig DOES have exactly as it was', async () => {
    const c = mount('curious');   // no curious group either; nearest is welcome
    await waitFor(() => expect(c.querySelector('#rig-face-welcome')).toBeTruthy());
    await waitFor(() => expect(shown(c)).toEqual(['rig-face-welcome']));
  });
});

// Only the curious pose may hold a window pointermove listener.
describe('MascotRig cursor tracking', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  type PoseName = Parameters<typeof MascotRig>[0]['pose'];
  const curious = (Object.keys(POSES) as PoseName[]).find((p) => POSES[p].face === 'curious')!;
  const notCurious = (Object.keys(POSES) as PoseName[]).find((p) => POSES[p].face !== 'curious')!;

  function pointermoveListeners(): number {
    const add = vi.mocked(window.addEventListener).mock.calls.filter((c) => c[0] === 'pointermove').length;
    const remove = vi.mocked(window.removeEventListener).mock.calls.filter((c) => c[0] === 'pointermove').length;
    return add - remove;
  }

  it('listens for pointermove only while the pose has the curious face', () => {
    vi.spyOn(window, 'addEventListener');
    vi.spyOn(window, 'removeEventListener');
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } as RigMotion };
    const draw = (pose: PoseName) => <MascotRig svgUrl={null} pose={pose} motionRef={motionRef} reducedEffects={false} />;

    const r = render(draw(notCurious));
    expect(pointermoveListeners()).toBe(0);

    r.rerender(draw(curious));
    expect(pointermoveListeners()).toBe(1);

    r.rerender(draw(notCurious));
    expect(pointermoveListeners()).toBe(0);

    r.rerender(draw(curious));
    expect(pointermoveListeners()).toBe(1);
    r.unmount();
    expect(pointermoveListeners()).toBe(0);
  });
});

// The idle body loop rides the rig's 30 fps update, not CSS keyframes, which make the browser draw at the
// panel's full refresh rate.
describe('idle body loop rides the 30 fps update', () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); });
  const rootOf = (c: HTMLElement) => c.querySelector<SVGGElement>('#rig-root');

  it('breathes by writing #rig-root on each tick, with no CSS loop class', async () => {
    vi.useFakeTimers();
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } as RigMotion };
    const r = render(<MascotRig svgUrl={null} pose="idle" motionRef={motionRef} reducedEffects={false} />);
    const root = rootOf(r.container)!;
    expect(root).toBeTruthy();
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) { act(() => { vi.advanceTimersByTime(33); }); seen.add(root.style.transform); }
    expect(root.style.transform).toMatch(/^translateY\(/);
    expect(seen.size).toBeGreaterThan(10);            // it actually moves
    expect(root.getAttribute('class') ?? '').not.toMatch(/rig-(breathing|bounce-loop|float-loop|sleep-loop|dizzy-sway)/);
  });

  it('holds still with Reduced effects and while peeking', async () => {
    const motionRef = { current: { vx: 0, vy: 0, dragging: false } as RigMotion };
    const reduced = render(<MascotRig svgUrl={null} pose="idle" motionRef={motionRef} reducedEffects />);
    expect(rootOf(reduced.container)!.style.transform).toBe('');
    cleanup();
    vi.useFakeTimers();
    const peek = render(<MascotRig svgUrl={null} pose="peek-left" motionRef={motionRef} reducedEffects={false} />);
    act(() => { vi.advanceTimersByTime(500); });
    expect(rootOf(peek.container)!.style.transform).toBe('');
  });
});
