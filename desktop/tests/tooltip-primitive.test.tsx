// @vitest-environment jsdom
// The app's own hover hint. Decided behaviour, not defaults: reachable by long-press (touch
// devices have no pointer); 800 ms delay with a fade between neighbours, do not shorten; and
// no wrapper element (the child is cloned), or dense rows like the status bar can shift.
// Painted position is anchor-position.ts's job: jsdom has no layout.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';
import { Tooltip } from '../src/renderer/components/ui/Tooltip';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const shown = (t: string) => screen.queryByText(t) !== null;

/**
 * Fake Date too, and start each test an hour after the last: the warm window is module-level
 * and compared against Date.now().
 */
let clock = Date.now();
const useTimers = () => {
  clock += 3_600_000;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: clock });
};

/** A real pointer. jsdom's fireEvent does not set pointerType on its own, and
 *  the whole hover/press split turns on it. */
const mouse = { pointerType: 'mouse' } as const;
const finger = { pointerType: 'touch' } as const;

describe('Q-4 — the hint waits as long as the OS bubble did', () => {
  it('shows nothing until the pointer has rested the full wait', () => {
    useTimers();
    render(<Tooltip text="Settings"><button>x</button></Tooltip>);
    fireEvent.pointerEnter(screen.getByRole('button'), mouse);

    act(() => { vi.advanceTimersByTime(799); });
    expect(shown('Settings')).toBe(false);

    act(() => { vi.advanceTimersByTime(1); });
    expect(shown('Settings')).toBe(true);
  });

  it('leaving before the second is up shows nothing at all', () => {
    useTimers();
    render(<Tooltip text="Settings"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerEnter(b, mouse);
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerLeave(b, mouse);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(shown('Settings')).toBe(false);
  });

  it('a neighbour opens on a short wait, not instantly, once the row is warm', () => {
    useTimers();
    render(
      <>
        <Tooltip text="Minimize"><button>a</button></Tooltip>
        <Tooltip text="Maximize"><button>b</button></Tooltip>
      </>,
    );
    const [a, b] = screen.getAllByRole('button');

    fireEvent.pointerEnter(a, mouse);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(shown('Minimize')).toBe(true);

    fireEvent.pointerLeave(a, mouse);
    fireEvent.pointerEnter(b, mouse);
    // Not instant: an instant hand-off teleports the bubble along the row.
    expect(shown('Maximize')).toBe(false);
    act(() => { vi.advanceTimersByTime(130); });
    expect(shown('Maximize')).toBe(true);
  });

  it('a pointer that never opened one does not warm the next', () => {
    useTimers();
    render(
      <>
        <Tooltip text="Minimize"><button>a</button></Tooltip>
        <Tooltip text="Maximize"><button>b</button></Tooltip>
      </>,
    );
    const [a, b] = screen.getAllByRole('button');
    // The warm window is app-wide and outlives one component, so let any
    // warmth left by an earlier hint expire before measuring.
    act(() => { vi.advanceTimersByTime(1000); });

    fireEvent.pointerEnter(a, mouse);
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.pointerLeave(a, mouse);
    fireEvent.pointerEnter(b, mouse);
    act(() => { vi.advanceTimersByTime(130); });
    expect(shown('Maximize')).toBe(false);
  });

  it('warmth expires, so a hint hovered much later waits its full second again', () => {
    useTimers();
    render(
      <>
        <Tooltip text="Minimize"><button>a</button></Tooltip>
        <Tooltip text="Maximize"><button>b</button></Tooltip>
      </>,
    );
    const [a, b] = screen.getAllByRole('button');
    fireEvent.pointerEnter(a, mouse);
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.pointerLeave(a, mouse);

    // Long enough after the row was last touched that this is a fresh ask.
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.pointerEnter(b, mouse);
    act(() => { vi.advanceTimersByTime(130); });
    expect(shown('Maximize'), 'warmth expired, so the short neighbour wait must not apply').toBe(false);
    act(() => { vi.advanceTimersByTime(800); });
    expect(shown('Maximize')).toBe(true);
  });
});

describe('Q-3 — a finger can reach the hint', () => {
  it('press and hold opens it', () => {
    useTimers();
    render(<Tooltip text="Session Files"><button>x</button></Tooltip>);
    fireEvent.pointerDown(screen.getByRole('button'), finger);
    act(() => { vi.advanceTimersByTime(450); });
    expect(shown('Session Files')).toBe(true);
  });

  it('a short tap on a greyed control that asks for it says why, and a scroll across it does not', () => {
    useTimers();
    render(<Tooltip text="Desktop is offline" tapOpens><button disabled>Enable</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerDown(b, { ...finger, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(b, { ...finger, clientX: 0, clientY: 30 });
    fireEvent.pointerUp(b, finger);
    expect(shown('Desktop is offline')).toBe(false);
    fireEvent.pointerDown(b, { ...finger, clientX: 0, clientY: 0 });
    fireEvent.pointerUp(b, finger);
    expect(shown('Desktop is offline')).toBe(true);
  });

  it('pressing the same control again puts the hint away (the tap may leave the screen)', () => {
    useTimers();
    render(<Tooltip text="Session Files"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerDown(b, finger);
    act(() => { vi.advanceTimersByTime(450); });
    fireEvent.pointerUp(b, finger);
    fireEvent.pointerDown(b, finger);
    fireEvent.pointerUp(b, finger);
    expect(shown('Session Files')).toBe(false);
  });

  it('a press that travels is a scroll, and opens nothing', () => {
    useTimers();
    render(<Tooltip text="Session Files"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerDown(b, { ...finger, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(b, { ...finger, clientX: 0, clientY: 40 });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(shown('Session Files')).toBe(false);
  });

  it('the replayed mouse events a tap produces do not open it', () => {
    useTimers();
    render(<Tooltip text="Session Files"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    // After a touch the browser replays the whole mouse sequence. Opening on
    // those would make a plain tap flash a hint the user never asked for.
    fireEvent.pointerEnter(b, finger);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(shown('Session Files')).toBe(false);
  });
});

describe('the swap cannot move anything on screen', () => {
  it('adds no element of its own around an ordinary control', () => {
    const { container } = render(
      <div>
        <Tooltip text="Settings"><button className="gear">x</button></Tooltip>
      </div>,
    );
    const row = container.firstElementChild!;
    expect(row.childElementCount).toBe(1);
    expect(row.firstElementChild!.tagName).toBe('BUTTON');
  });

  it('adds none around a DISABLED control either', () => {
    // Chromium suppresses `click` on a disabled control but still fires pointer events there, so
    // the clone is enough; a wrapper would collapse StatusBar's `w-full` row.
    const { container } = render(
      <div>
        <Tooltip text="At least one theme must stay in the cycle">
          <button disabled className="w-full">x</button>
        </Tooltip>
      </div>,
    );
    const row = container.firstElementChild!;
    expect(row.childElementCount).toBe(1);
    expect(row.firstElementChild!.tagName).toBe('BUTTON');
  });
});

describe("the control's own handlers survive", () => {
  it('runs a drag handler the control already had, as well as the hint', () => {
    useTimers();
    const dragged: string[] = [];
    render(
      <Tooltip text="Edit chip">
        <div
          role="button"
          onPointerDown={() => dragged.push('down')}
          onPointerMove={() => dragged.push('move')}
          onPointerUp={() => dragged.push('up')}
        >
          chip
        </div>
      </Tooltip>,
    );
    const row = screen.getByRole('button');
    fireEvent.pointerDown(row, { ...finger, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(row, { ...finger, clientX: 0, clientY: 30 });
    fireEvent.pointerUp(row, finger);
    // Cloning with a plain spread would have REPLACED these and deleted
    // drag-to-reorder, with nothing failing to say so.
    expect(dragged).toEqual(['down', 'move', 'up']);
  });

  it('still shows its own hint on a control that has handlers', () => {
    useTimers();
    render(
      <Tooltip text="Edit chip">
        <div role="button" onPointerDown={() => {}}>chip</div>
      </Tooltip>,
    );
    fireEvent.pointerEnter(screen.getByRole('button'), mouse);
    act(() => { vi.advanceTimersByTime(800); });
    expect(shown('Edit chip')).toBe(true);
  });
});

describe('the hint still reaches a screen reader', () => {
  it('names a control that has no words of its own', () => {
    render(<Tooltip text="Minimize"><button><svg /></button></Tooltip>);
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Minimize');
  });

  it('only DESCRIBES a control that already reads as something', () => {
    render(<Tooltip text="Click to cycle theme"><button>Midnight</button></Tooltip>);
    const b = screen.getByRole('button');
    expect(b.getAttribute('aria-label')).toBe(null);
  });

  it('leaves an existing name alone', () => {
    render(<Tooltip text="Projects"><button aria-label="Open Projects"><svg /></button></Tooltip>);
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Open Projects');
  });
});

describe('a hint with nothing to say says nothing', () => {
  it('renders no bubble for empty text', () => {
    useTimers();
    const { container } = render(<Tooltip text=""><button>x</button></Tooltip>);
    fireEvent.pointerEnter(screen.getByRole('button'), mouse);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(container.ownerDocument.querySelector('[role="tooltip"]')).toBe(null);
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(null);
  });
});

describe('a click or tap does not leave the hint behind', () => {
  it('the focus a mouse click gives the control does not reopen the hint it closed', () => {
    render(<Tooltip text="Hint"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerDown(b, mouse);
    fireEvent.focus(b);
    fireEvent.pointerUp(b, mouse);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('nor does the focus a tap gives it', () => {
    render(<Tooltip text="Hint"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerDown(b, finger);
    fireEvent.focus(b);
    fireEvent.pointerUp(b, finger);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('nor does the focus a tap gives it AFTER the finger lifts (the browser replays mouse events late)', () => {
    render(<Tooltip text="Hint"><button>x</button></Tooltip>);
    const b = screen.getByRole('button');
    fireEvent.pointerDown(b, finger);
    fireEvent.pointerUp(b, finger);
    fireEvent.focus(b);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('focus from the keyboard still opens it', () => {
    render(<Tooltip text="Hint"><button>x</button></Tooltip>);
    fireEvent.focus(screen.getByRole('button'));
    expect(screen.getByRole('tooltip').textContent).toBe('Hint');
  });
});

// An undefined hint (a session created without a name) must not throw.
describe('a missing hint text', () => {
  it('renders the control and never throws when the text is undefined', () => {
    expect(() => render(<Tooltip text={undefined as unknown as string}><button>pill</button></Tooltip>)).not.toThrow();
    expect(screen.getByRole('button', { name: 'pill' })).toBeTruthy();
  });
});
