// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { render, cleanup, fireEvent, within, screen, waitFor, act } from '@testing-library/react';
import { join } from 'path';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import SessionStrip from '../src/renderer/components/SessionStrip';
import { SessionDropZone } from '../src/renderer/components/SessionDropZone';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { SESSION_DRAG_MIME, endLocalSessionDrag } from '../src/renderer/session-drag-model';
import { STATUS_LABEL, type SessionStatusColor } from '../src/renderer/components/StatusDot';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { readStripped, RENDERER } from './helpers/guard-scope';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';

// The chat-tab strip (header pills) and its "All sessions" menu, mounted for real. Every
// scenario is something a person does with a mouse, a finger or the keyboard.

const MY_WINDOW = 1;
const ROW_H = 40;
const sess = (id: string, name: string) =>
  ({ id, name, cwd: '/home/d/projects/thing', status: 'active', permissionMode: 'normal' }) as any;
const THREE = [sess('a', 'alpha'), sess('b', 'beta'), sess('c', 'gamma')];

// jsdom has no DataTransfer; model what the real one does with types/data.
function transfer(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get types() { return Array.from(data.keys()); },
    setData: (t: string, v: string) => { data.set(t, v); },
    getData: (t: string) => data.get(t) ?? '',
    setDragImage: vi.fn(), dropEffect: 'none', effectAllowed: 'uninitialized',
    files: [] as { name: string }[],
  };
}
const sessionDrag = (id: string) => transfer({ [SESSION_DRAG_MIME]: id });
const fileDrag = () => Object.assign(transfer({ Files: '' }), { files: [{ name: 'report.pdf' }] });

// WHY a real MouseEvent: fireEvent.dragOver carries no clientX/Y, so every midline test would silently
// take the same branch.
function dispatchDrag(el: HTMLElement, type: 'dragover' | 'drop', dt: unknown, clientY: number) {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 150, clientY });
  Object.defineProperty(ev, 'dataTransfer', { value: dt });
  fireEvent(el, ev);
}
const mouse = { button: 0, pointerId: 1, pointerType: 'mouse' };
const touch = { button: 0, pointerId: 1, pointerType: 'touch' };

const detach = {
  dragAdopt: vi.fn(), detachLive: vi.fn(async () => ({ windowId: 2 })), detachStart: vi.fn(),
  dragStarted: vi.fn(), dragEnded: vi.fn(), dragDropped: vi.fn(), openDetached: vi.fn(), focusAndSwitch: vi.fn(),
  dropResolve: vi.fn(async () => ({ targetWindowId: null })),
  getDirectory: vi.fn(async () => ({ leaderWindowId: MY_WINDOW, windows: [] })),
  onCrossWindowCursor: vi.fn(() => () => {}), onDirectoryUpdated: vi.fn(() => () => {}),
};

let platform = { platform: 'linux', wayland: true };
let naming = true;

beforeAll(() => {
  // The strip packs pills against its parent's width and measures labels on a canvas; jsdom gives 0 and an error.
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 });
  (HTMLCanvasElement.prototype as any).getContext = () => ({ measureText: (t: string) => ({ width: t.length * 7 }), font: '' });
});
afterAll(() => { delete (HTMLElement.prototype as any).clientWidth; });

function freshBody() {
  cleanup();
  document.body.innerHTML = '';
  // The menu portals into #root (so it inherits the theme); jsdom has none.
  const r = document.createElement('div'); r.id = 'root'; document.body.appendChild(r);
}
beforeEach(() => {
  vi.clearAllMocks();
  endLocalSessionDrag();
  resetWatchStates();
  platform = { platform: 'linux', wayland: true };
  naming = true;
  freshBody();
});

function mountStrip(extra: Partial<React.ComponentProps<typeof SessionStrip>> = {}, opts: { menu?: boolean } = {}) {
  freshBody(); // one strip on screen at a time, so by-label queries are unambiguous
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES, detach, platformFacts: platform,
    tags: { list: async () => [] }, on: { tagsChanged: () => () => {} },
    session: { getMeta: async () => ({ tags: [], flags: {}, note: '' }) },
    ...(naming ? { sessionNaming: {
      get: async () => ({ mode: 'basic', model: null }), set: async () => {},
      title: async (_id: string, fallback: string) => ({ title: fallback, manual: false }), rename: async () => {},
    } } : {}),
  };
  const onReorderSessions = vi.fn(); const onSelectSession = vi.fn(); const onCloseSession = vi.fn();
  const view = render(
    <EscCloseProvider>
      <ArtifactProvider value={{ state: {} as any, dispatch: vi.fn() } as any}>
        <SessionStrip sessions={THREE} activeSessionId="a" onSelectSession={onSelectSession} onCreateSession={vi.fn()}
          onCloseSession={onCloseSession} onOpenResumeBrowser={vi.fn()} onReorderSessions={onReorderSessions}
          myWindowId={MY_WINDOW} {...extra} />
      </ArtifactProvider>
    </EscCloseProvider>,
  );
  const bar = view.container.querySelector('[data-session-strip]') as HTMLElement;
  const pills = Array.from(bar.querySelectorAll('[data-session-idx]')) as HTMLElement[];
  const inMenu = () => (Array.from(document.querySelectorAll('[data-session-id]')) as HTMLElement[]).filter((el) => !el.closest('[data-session-strip]'));
  const h = { ...view, bar, pills, onReorderSessions, onSelectSession, onCloseSession, inMenu, rows: [] as HTMLElement[], grips: [] as HTMLElement[] };
  if (opts.menu) {
    fireEvent.click(view.getByLabelText(/all sessions/i));
    h.rows = inMenu();
    // A real stacked layout so "above the midline" is a position, not jsdom's all-zero boxes.
    h.rows.forEach((row, i) => {
      row.getBoundingClientRect = () => ({ top: i * ROW_H, bottom: (i + 1) * ROW_H, height: ROW_H, left: 0, right: 300, width: 300, x: 0, y: i * ROW_H, toJSON: () => ({}) }) as DOMRect;
    });
    h.grips = h.rows.map((r) => r.querySelector('[data-menu-drag-grip]') as HTMLElement);
  }
  return h;
}
type Strip = ReturnType<typeof mountStrip>;

function dragRowOnto(g: Strip, from: number, over: number, half: 'above' | 'below' = 'below') {
  const dt = transfer();
  fireEvent.dragStart(g.grips[from], { dataTransfer: dt });
  const y = over * ROW_H + (half === 'above' ? ROW_H * 0.25 : ROW_H * 0.75);
  dispatchDrag(g.rows[over], 'dragover', dt, y);
  dispatchDrag(g.rows[over], 'drop', dt, y);
  return dt;
}
// The pointer path's drop runs behind dropResolve; wait for that mock to settle, not a clock.
async function flushDropResolution() {
  await Promise.all(detach.dropResolve.mock.results.map((r) => r.value).filter(Boolean));
  await Promise.resolve();
}
const peerRows = () => (Array.from(document.querySelectorAll('[draggable="true"]')) as HTMLElement[])
  .filter((el) => !el.hasAttribute('data-menu-drag-grip') && !el.hasAttribute('data-session-id') && !el.closest('[data-session-strip]'));

describe('reordering chats from the All sessions menu', () => {
  it('a grip drag moves the row up or down and lands before or after the row under the cursor', () => {
    // [from, over, half, expected onReorderSessions args | null]
    const cases: Array<[number, number, 'above' | 'below', [number, number] | null]> = [
      [0, 2, 'below', [0, 2]], // down: lands after gamma
      [2, 0, 'below', [2, 1]], // up
      [0, 2, 'above', [0, 1]], // top half lands before gamma
      [1, 1, 'below', null],   // back where it started: nothing
    ];
    for (const [from, over, half, want] of cases) {
      const g = mountStrip({}, { menu: true });
      const dt = dragRowOnto(g, from, over, half);
      expect(dt.getData(SESSION_DRAG_MIME), `${from}->${over} ${half}`).toBe(['a', 'b', 'c'][from]);
      expect(dt.effectAllowed).toBe('move');
      if (want) expect(g.onReorderSessions).toHaveBeenCalledWith(...want);
      else expect(g.onReorderSessions).not.toHaveBeenCalled();
      endLocalSessionDrag();
    }
  });

  it('works the same on a live-window platform', () => {
    platform = { platform: 'win32', wayland: false };
    const g = mountStrip({}, { menu: true });
    expect(g.grips.every((x) => x.getAttribute('draggable') === 'true')).toBe(true);
    dragRowOnto(g, 0, 2);
    expect(g.onReorderSessions).toHaveBeenCalledWith(0, 2);
  });

  it('a finished drag leaves no stuck drop target, and a foreign file is ignored', () => {
    const g = mountStrip({}, { menu: true });
    const dt = transfer();
    fireEvent.dragStart(g.grips[0], { dataTransfer: dt });
    fireEvent.dragEnd(g.grips[0], { dataTransfer: dt });
    fireEvent.drop(g.rows[1], { dataTransfer: transfer() }); // stray drop with no payload
    const file = fileDrag();
    fireEvent.dragOver(g.rows[1], { dataTransfer: file });
    fireEvent.drop(g.rows[1], { dataTransfer: file });
    expect(file.dropEffect).toBe('none');
    expect(g.onReorderSessions).not.toHaveBeenCalled();
    expect(detach.dragAdopt).not.toHaveBeenCalled();
  });

  it('a row dragged in from ANOTHER window is adopted, not treated as a reorder', () => {
    const g = mountStrip({}, { menu: true });
    const dt = sessionDrag('from-elsewhere');
    fireEvent.dragOver(g.rows[1], { dataTransfer: dt });
    expect(dt.dropEffect).toBe('move');
    fireEvent.drop(g.rows[1], { dataTransfer: dt });
    expect(detach.dragAdopt).toHaveBeenCalledWith({ sessionId: 'from-elsewhere' });
    expect(g.onReorderSessions).not.toHaveBeenCalled();
  });

  it('the header pills carry no grip, so the grip bail can never reach a pill drag', () => {
    const g = mountStrip({}, { menu: true });
    expect(g.bar.querySelectorAll('[data-menu-drag-grip]')).toHaveLength(0);
    expect(g.bar.querySelectorAll('[data-session-idx]').length).toBeGreaterThan(0);
  });
});

describe('pressing rows in the All sessions menu', () => {
  it('pressing the grip does not start the pill bar drag', async () => {
    const g = mountStrip({}, { menu: true });
    fireEvent.pointerDown(g.grips[1], { ...mouse, clientX: 40, clientY: 200 });
    fireEvent.pointerMove(g.rows[1], { ...mouse, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(g.rows[1], { ...mouse, clientX: 200, clientY: 200 });
    await flushDropResolution();
    expect(g.onReorderSessions).not.toHaveBeenCalled();
    expect(g.onSelectSession).not.toHaveBeenCalled();
    expect(detach.dropResolve).not.toHaveBeenCalled();
  });

  it('a touch swipe scrolls the menu without selecting, tearing off or closing it', async () => {
    const g = mountStrip({}, { menu: true });
    const name = within(g.rows[1]).getByText('beta');
    fireEvent.pointerDown(name, { ...touch, clientX: 200, clientY: 200 });
    fireEvent.pointerMove(name, { ...touch, buttons: 1, clientX: 200, clientY: 120 });
    fireEvent.pointerUp(name, { ...touch, clientX: 200, clientY: 120 });
    await flushDropResolution();
    expect(detach.dropResolve).not.toHaveBeenCalled();
    expect(detach.detachLive).not.toHaveBeenCalled();
    expect(g.onSelectSession).not.toHaveBeenCalled();
    expect(g.rows[1].isConnected).toBe(true);
  });

  it('a touch tap selects the session and closes the menu; a mouse press selects too', async () => {
    const g = mountStrip({}, { menu: true });
    const name = within(g.rows[1]).getByRole('button', { name: 'beta' });
    fireEvent.pointerDown(name, { ...touch, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(name, { ...touch, clientX: 200, clientY: 200 });
    fireEvent.click(name);
    await flushDropResolution();
    expect(g.onSelectSession).toHaveBeenCalledTimes(1);
    expect(g.onSelectSession).toHaveBeenCalledWith('b');
    expect(detach.dropResolve).not.toHaveBeenCalled();
    expect(g.rows[1].isConnected).toBe(false);

    // Positive control: the mouse still reaches the pointer path (tear-off on Windows/macOS rides it).
    const m = mountStrip({}, { menu: true });
    const mname = within(m.rows[2]).getByText('gamma');
    fireEvent.pointerDown(mname, { ...mouse, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(mname, { ...mouse, clientX: 200, clientY: 200 });
    await flushDropResolution();
    expect(m.onSelectSession).toHaveBeenCalledWith('c');
  });

  it('touching a header pill selects it and still uses the pill drag path', async () => {
    const g = mountStrip();
    const pill = g.pills[1];
    fireEvent.pointerDown(pill, { ...touch, clientX: 100, clientY: 10 });
    expect(g.onSelectSession).toHaveBeenCalledWith('b');
    fireEvent.pointerMove(pill, { ...touch, buttons: 1, clientX: 180, clientY: 10 });
    fireEvent.pointerUp(pill, { ...touch, clientX: 180, clientY: 10 });
    await flushDropResolution();
    expect(detach.dropResolve).toHaveBeenCalledTimes(1);
  });
});

describe('finger scrolling versus dragging', () => {
  // WHY the class names are checked: they are not styling. `touch-pan-y` lets a finger swipe scroll the menu
  // list natively; `touch-none` on header pills hands the finger to the pill drag. jsdom cannot scroll, so the
  // class is the only place this is visible. Swap them and phones either cannot scroll the menu or cannot drag a tab.
  it('menu and other-window rows let a finger scroll; header pills claim the finger', () => {
    const g = mountStrip({
      windowDirectory: { leaderWindowId: MY_WINDOW, windows: [
        { window: { id: 2, label: 'window 2', createdAt: 0 }, sessions: [sess('theirs', 'their session')] },
      ] } as any,
    }, { menu: true });
    for (const row of [...g.rows, ...peerRows()]) {
      // styling-hook: touch-pan-y / touch-none decide who owns a finger (native scroll vs pill drag); jsdom cannot scroll
      expect(row.classList.contains('touch-pan-y')).toBe(true);
      expect(row.classList.contains('touch-none')).toBe(false); // styling-hook: same finger-ownership class, see above
    }
    expect(peerRows()).toHaveLength(1);
    for (const pill of g.pills) expect(pill.classList.contains('touch-none')).toBe(true); // styling-hook: touch-none hands the finger to the pill drag; jsdom cannot drag
  });
});

describe('dragging a tab on Linux/Wayland (the browser carries the drag)', () => {
  it('every pill is draggable, and dragstart carries only the session id as a MOVE', () => {
    const { pills } = mountStrip();
    expect(pills).toHaveLength(3);
    expect(pills.every((p) => p.getAttribute('draggable') === 'true')).toBe(true);
    const dt = transfer();
    fireEvent.pointerDown(pills[1], { ...mouse, clientX: 100, clientY: 10 });
    fireEvent.dragStart(pills[1], { dataTransfer: dt, clientX: 100, clientY: 10 });
    expect(dt.getData(SESSION_DRAG_MIME)).toBe('b');
    expect(dt.effectAllowed).toBe('move');
    expect(dt.setDragImage).toHaveBeenCalled();
    // No screen-coordinate ticker: on Wayland it would stream zeros.
    expect(detach.dragStarted).not.toHaveBeenCalled();
  });

  it('a session dropped from another window is claimed, naming ONLY the session', () => {
    const { bar } = mountStrip();
    const dt = sessionDrag('from-elsewhere');
    fireEvent.dragOver(bar, { dataTransfer: dt });
    expect(dt.dropEffect).toBe('move');
    fireEvent.drop(bar, { dataTransfer: dt });
    expect(detach.dragAdopt).toHaveBeenCalledWith({ sessionId: 'from-elsewhere' });
    // A renderer-supplied source window could misdirect a transfer, so none is sent.
    expect(Object.keys(detach.dragAdopt.mock.calls[0][0])).toEqual(['sessionId']);
  });

  it('our own pill dropped back on the strip is a reorder, not an adoption; a real file is left alone', () => {
    const { bar, pills, onReorderSessions, onSelectSession } = mountStrip();
    const dt = transfer();
    fireEvent.pointerDown(pills[0], { ...mouse, clientX: 20, clientY: 10 });
    fireEvent.dragStart(pills[0], { dataTransfer: dt, clientX: 20, clientY: 10 });
    // jsdom lays nothing out, so the drop lands in place; the ROUTE is what is pinned.
    fireEvent.dragOver(bar, { dataTransfer: dt, clientX: 200, clientY: 10 });
    fireEvent.drop(bar, { dataTransfer: dt, clientX: 200, clientY: 10 });
    expect(detach.dragAdopt).not.toHaveBeenCalled();
    expect(onSelectSession).toHaveBeenCalledWith('a');
    expect(onReorderSessions.mock.calls.every(([f, t]) => typeof f === 'number' && typeof t === 'number')).toBe(true);

    const file = fileDrag();
    fireEvent.dragOver(bar, { dataTransfer: file });
    fireEvent.drop(bar, { dataTransfer: file });
    expect(detach.dragAdopt).not.toHaveBeenCalled();
    expect(file.dropEffect).toBe('none');
  });

  it('a press released away from the strip, or a hover with no button, never leaves a pill stuck to the cursor', () => {
    const { bar, pills } = mountStrip();
    const twin = () => bar.querySelector(':scope > div[aria-hidden]:not([data-ghost])');
    // No pointer capture here, so the release can land anywhere.
    fireEvent.pointerDown(pills[1], { ...mouse, buttons: 1, clientX: 100, clientY: 10 });
    fireEvent.pointerUp(document.body, { ...mouse, buttons: 0, clientX: 100, clientY: 300 });
    fireEvent.pointerMove(bar, { ...mouse, buttons: 1, clientX: 160, clientY: 10 });
    fireEvent.pointerMove(bar, { ...mouse, buttons: 1, clientX: 200, clientY: 10 });
    expect(twin()).toBeNull();
    // A release swallowed entirely (window switch, native menu): hovering must not drag.
    fireEvent.pointerDown(pills[1], { ...mouse, buttons: 1, clientX: 100, clientY: 10 });
    fireEvent.pointerMove(bar, { ...mouse, buttons: 0, clientX: 160, clientY: 10 });
    fireEvent.pointerMove(bar, { ...mouse, buttons: 0, clientX: 200, clientY: 10 });
    expect(twin()).toBeNull();
  });

  it('a drag nothing accepted opens a new window; an accepted one, or a lone session, does not', () => {
    // [sessions, dropEffect at dragend, expected opens]
    const cases: Array<[any[] | undefined, string, number]> = [
      [undefined, 'none', 1], [undefined, 'move', 0], [[sess('only', 'solo')], 'none', 0],
    ];
    for (const [sessions, effect, opens] of cases) {
      detach.openDetached.mockClear();
      const { pills } = mountStrip(sessions ? { sessions } : {});
      const dt = transfer();
      fireEvent.pointerDown(pills[0], { ...mouse, clientX: 20, clientY: 10 });
      fireEvent.dragStart(pills[0], { dataTransfer: dt, clientX: 20, clientY: 10 });
      dt.dropEffect = effect; // an Escape also ends with 'none', and is meant to open a window too
      fireEvent.dragEnd(pills[0], { dataTransfer: dt });
      expect(detach.openDetached, effect).toHaveBeenCalledTimes(opens);
      if (opens) expect(detach.openDetached).toHaveBeenCalledWith({ sessionId: 'a' });
      expect(detach.detachStart).not.toHaveBeenCalled();
      endLocalSessionDrag();
    }
  });

  it('right-click offers a new window and every other window by name, and refuses for a lone session', () => {
    const { pills, getByText } = mountStrip({
      windowDirectory: { leaderWindowId: MY_WINDOW, windows: [
        { window: { id: MY_WINDOW, label: 'window 1', createdAt: 0 }, sessions: [] },
        { window: { id: 7, label: 'window 2', createdAt: 0 }, sessions: [sess('z', 'zeta')] },
      ] } as any,
    });
    fireEvent.contextMenu(pills[1], { clientX: 50, clientY: 20 });
    fireEvent.click(getByText(/new window/i));
    expect(detach.openDetached).toHaveBeenCalledWith({ sessionId: 'b' });
    fireEvent.contextMenu(pills[1], { clientX: 50, clientY: 20 });
    fireEvent.click(getByText(/window 2/i));
    expect(detach.dragDropped).toHaveBeenCalledWith({ sessionId: 'b', targetWindowId: 7, insertIndex: 0 });
    expect(screen.queryByText(/window 1/i)).toBeNull(); // never offers its own window
  });

  it('the pill menu will not tear off a window\'s only session', () => {
    const { pills, getByText } = mountStrip({ sessions: [sess('only', 'solo')] });
    fireEvent.contextMenu(pills[0], { clientX: 50, clientY: 20 });
    const item = getByText(/new window/i).closest('button, [role="menuitem"]') as HTMLElement;
    expect(item.getAttribute('aria-disabled') === 'true' || (item as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(item);
    expect(detach.openDetached).not.toHaveBeenCalled();
  });

  // A tab showing another computer's chat can't be opened in a window of its own yet, so no route offers it.
  const watchBeta = () => applyWatchState({ sessionId: 'b', hostDevice: 'laptop', version: 'ab', state: 'live' });
  const isDisabled = (el: HTMLElement) => {
    const item = el.closest('button, [role="menuitem"]') as HTMLButtonElement;
    return item.getAttribute('aria-disabled') === 'true' || item.disabled;
  };

  it('a tab showing another computer\'s chat greys both move entries, as an ended tab does', () => {
    watchBeta();
    const { pills, getByText } = mountStrip({ windowDirectory: { leaderWindowId: MY_WINDOW, windows: [
      { window: { id: 7, label: 'window 2', createdAt: 0 }, sessions: [sess('z', 'zeta')] },
    ] } as any });
    fireEvent.contextMenu(pills[1], { clientX: 50, clientY: 20 });
    expect(isDisabled(getByText(/new window/i))).toBe(true);
    expect(isDisabled(getByText(/window 2/i))).toBe(true);
  });

  it('dragged out of the window on Windows or macOS it stays, and still reorders', async () => {
    platform = { platform: 'win32', wayland: false };
    watchBeta();
    const { pills, onReorderSessions } = mountStrip();
    fireEvent.pointerDown(pills[1], { ...mouse, clientX: 150, clientY: 10 });
    fireEvent.pointerMove(pills[1], { ...mouse, buttons: 1, clientX: 20, clientY: 400 });
    fireEvent.pointerUp(pills[1], { ...mouse, clientX: 20, clientY: 400 });
    await act(async () => { await Promise.resolve(); });
    expect(detach.detachLive).not.toHaveBeenCalled();
    expect(detach.detachStart).not.toHaveBeenCalled();
    expect(detach.dragStarted).not.toHaveBeenCalled();
    expect(detach.dropResolve).not.toHaveBeenCalled();
    expect(onReorderSessions).toHaveBeenCalled();
  });

  it('dragged out on Linux it opens no window', () => {
    watchBeta();
    const { pills } = mountStrip();
    const dt = transfer();
    fireEvent.pointerDown(pills[1], { ...mouse, clientX: 150, clientY: 10 });
    fireEvent.dragStart(pills[1], { dataTransfer: dt, clientX: 150, clientY: 10 });
    dt.dropEffect = 'none';
    fireEvent.dragEnd(pills[1], { dataTransfer: dt });
    expect(detach.openDetached).not.toHaveBeenCalled();
  });

  it('dragged from the list onto the chat it opens no window and offers none', () => {
    watchBeta();
    const h = mountStrip({}, { menu: true });
    const zone = render(<SessionDropZone sessions={THREE} />);
    const dt = transfer();
    fireEvent.dragStart(h.grips[1], { dataTransfer: dt });
    fireEvent.dragEnter(document.body, { dataTransfer: dt });
    expect(zone.container.querySelector('[data-session-drop-zone]')).toBeNull();
    fireEvent.dragEnd(h.grips[1], { dataTransfer: dt });
  });

  it('on other platforms the pills are not browser drags and a dropped session is not claimed', () => {
    platform = { platform: 'win32', wayland: false };
    const { pills, bar } = mountStrip();
    expect(pills.some((p) => p.getAttribute('draggable') === 'true')).toBe(false);
    const dt = sessionDrag('from-elsewhere');
    fireEvent.dragOver(bar, { dataTransfer: dt });
    fireEvent.drop(bar, { dataTransfer: dt });
    expect(detach.dragAdopt).not.toHaveBeenCalled();
    expect(dt.dropEffect).toBe('none');
  });
});

describe('renaming and closing from the All sessions menu', () => {
  it('every row has a pencil beside its name, and none where naming has no backend', () => {
    const g = mountStrip({}, { menu: true });
    for (const [row, name] of [[g.rows[0], 'alpha'], [g.rows[1], 'beta']] as const) {
      expect(within(row).getByRole('button', { name: new RegExp(`rename ${name}`, 'i') })).toBeTruthy();
    }
        naming = false; // an Android phone running Claude Code locally
    const bare = mountStrip({}, { menu: true });
    expect(within(bare.rows[0]).queryByRole('button', { name: /rename/i })).toBeNull();
  });

  it('the name and the keyboard switch sessions; the pencil opens rename without switching', () => {
    const g = mountStrip({}, { menu: true });
    fireEvent.click(within(g.rows[1]).getByText('beta'));
    expect(g.onSelectSession).toHaveBeenCalledWith('b');
    g.onSelectSession.mockClear();

    const g2 = mountStrip({}, { menu: true });
    const target = within(g2.rows[2]).getByRole('button', { name: 'gamma' });
    expect(target.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(target, { key: 'Enter' });
    expect(g2.onSelectSession).toHaveBeenCalledWith('c');
    g2.onSelectSession.mockClear();

    const g3 = mountStrip({}, { menu: true });
    fireEvent.click(within(g3.rows[1]).getByRole('button', { name: /rename beta/i }));
    expect(g3.onSelectSession).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeTruthy();
  });

  it('Escape closes the menu, and the rename dialog opened from it, one layer per press', async () => {
    const g = mountStrip({}, { menu: true });
    expect(g.inMenu()).toHaveLength(3);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(g.inMenu()).toHaveLength(0);

    fireEvent.click(g.getByLabelText(/all sessions/i));
    fireEvent.click(within(g.inMenu()[1]).getByRole('button', { name: /rename beta/i }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('sessions in other windows', () => {
  const mountPeers = (statuses: Array<[string, SessionStatusColor]> = [], extra: object = {}) => {
    const local = { ...sess('local', 'my session'), ...extra };
    const directory = {
      leaderWindowId: MY_WINDOW,
      windows: [
        { window: { id: MY_WINDOW, label: 'window 1', createdAt: 0 }, sessions: [local] },
        { window: { id: 2, label: 'window 2', createdAt: 0 }, sessions: [{ ...sess('theirs', 'their session'), ...extra }] },
      ],
    } as any;
    const g = mountStrip({
      sessions: [local], activeSessionId: 'local',
      sessionStatuses: new Map<string, SessionStatusColor>(statuses), windowDirectory: directory,
    }, { menu: true });
    return { ...g, peer: peerRows()[0] };
  };

  it('closing a peer row names the session, so the confirm prompt is not blank', () => {
    const { peer, onCloseSession } = mountPeers();
    fireEvent.click(within(peer).getByLabelText(/close session/i));
    expect(onCloseSession).toHaveBeenCalledWith('theirs', 'their session');
  });

  it('dragging a peer row onto this window\'s list claims it; clicking it focuses its window', () => {
    const { peer, rows } = mountPeers();
    const dt = transfer();
    fireEvent.dragStart(peer, { dataTransfer: dt });
    expect(dt.getData(SESSION_DRAG_MIME)).toBe('theirs');
    fireEvent.dragOver(rows[0], { dataTransfer: dt });
    expect(dt.dropEffect).toBe('move');
    fireEvent.drop(rows[0], { dataTransfer: dt });
    expect(detach.dragAdopt).toHaveBeenCalledWith({ sessionId: 'theirs' });

    fireEvent.click(within(peer).getByText('their session'));
    expect(detach.focusAndSwitch).toHaveBeenCalledWith({ windowId: 2, sessionId: 'theirs' });
  });

  it('shows the peer session as working when the feed says green, and inactive when nothing knows', () => {
    const { peer } = mountPeers([['theirs', 'green']]);
    expect(within(peer).getByText(STATUS_LABEL.green)).toBeTruthy();
    const quiet = mountPeers();
    expect(within(quiet.peer).queryByText(STATUS_LABEL.green)).toBeNull();
    expect(within(quiet.peer).getByText(STATUS_LABEL.gray)).toBeTruthy();
  });

  it('both lists say the same things about a session: name, danger, folder, model, status', () => {
    const { peer, rows } = mountPeers([], { permissionMode: 'bypass', provider: 'claude', model: 'sonnet' });
    for (const [row, name] of [[rows[0], 'my session'], [peer, 'their session']] as const) {
      expect(within(row).getByText(name)).toBeTruthy();
      expect(within(row).getByText('Danger')).toBeTruthy();
      expect(within(row).getByText('thing')).toBeTruthy();
      expect(within(row).getByText(/sonnet/i)).toBeTruthy();
      expect(within(row).getByText('Idle')).toBeTruthy();
    }
    expect(screen.getByText('window 2')).toBeTruthy();
  });

  it('a foreign file dragged over this window\'s list is ignored', () => {
    const { rows } = mountPeers();
    const dt = fileDrag();
    fireEvent.dragOver(rows[0], { dataTransfer: dt });
    fireEvent.drop(rows[0], { dataTransfer: dt });
    expect(detach.dragAdopt).not.toHaveBeenCalled();
    expect(dt.dropEffect).toBe('none');
  });
});

// WHY source text: jsdom has no layout or ResizeObserver, so the busy-app render budget cannot see these;
// they once ran after EVERY commit (~120 forced style flushes a second while a reply streamed).
describe('the strip\'s layout effects stay cheap', () => {
  const src = () => ['SessionStrip.tsx', 'header/use-pill-drag.ts', 'header/use-pill-packing.ts']
    .map((f) => readStripped(join(RENDERER, 'components', f))).join('\n');
  function layoutEffects(text: string) {
    const out: Array<{ line: number; hasDeps: boolean }> = [];
    const re = /^([ \t]*)useLayoutEffect\(/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const line = text.slice(0, m.index).split('\n').length;
      const eol = text.indexOf('\n', m.index);
      const first = text.slice(m.index, eol === -1 ? undefined : eol);
      if (/\}\s*,\s*\[[^\]]*\]\s*\)\s*;?\s*$/.test(first)) { out.push({ line, hasDeps: true }); continue; }
      if (/\}\s*\)\s*;?\s*$/.test(first)) { out.push({ line, hasDeps: false }); continue; }
      const c = new RegExp(`^${m[1]}\\}(\\)|, \\[)`, 'm').exec(text.slice(eol + 1));
      if (!c) throw new Error(`no end for the useLayoutEffect at line ${line}`);
      out.push({ line, hasDeps: c[1] === ', [' });
    }
    return out;
  }

  it('at most one layout effect has no dependency list, and style reads wait for the theme to be applied', () => {
    const effects = layoutEffects(src());
    expect(effects.length).toBeGreaterThanOrEqual(4); // a miscount means the parser broke
    expect(effects.filter((e) => !e.hasDeps)).toHaveLength(1); // the drag-settle effect reads no DOM
    // Keyed on `theme`, an effect reads the OUTGOING theme; `themeApplied` bumps once the DOM is current.
    expect(src()).toMatch(/getComputedStyle\(nameEl\)\.font[\s\S]{0,200}\}, \[themeApplied, hasPills\]\);/);
    expect(src()).toMatch(/motionWindowMs\(pillBarRef\.current\)[\s\S]{0,120}\}, \[themeApplied\]\);/);
    expect(src()).not.toMatch(/\}, \[[^\]]*\b(themeSlug|theme|reducedEffects)\b[^\]]*\]\);/);
  });

  it('repack is stable and the room is read in the observer, so switching sessions does not re-subscribe it', () => {
    const repack = /const repack = useCallback\([\s\S]*?\}, (\[[^\]]*\])\);/.exec(src());
    expect(repack?.[1], 'repack deps').toBe('[]');
    const observer = /new ResizeObserver\([\s\S]*?\n  \}, (\[[^\]]*\])\);/.exec(src());
    expect(observer?.[1], 'observer effect deps').not.toMatch(/activeSessionId|measurementsOf/);
    expect(src()).toMatch(/new ResizeObserver\([\s\S]{0,80}stripBudget\(/);
  });
});

describe('holding Shift', () => {
  const chat = (id: string) => ({ id, name: id, cwd: '/tmp', status: 'active', permissionMode: 'normal' } as any);
  const listOpen = () => Array.from(document.querySelectorAll('[data-session-id="b"]')).some((el) => !el.closest('[data-session-strip]'));
  const hold = () => { act(() => { fireEvent.keyDown(window, { key: 'Shift' }); }); };
  const wait = () => { act(() => { vi.advanceTimersByTime(500); }); };
  beforeEach(() => {
    document.body.innerHTML = '';
    (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, tags: { list: async () => [] }, on: { tagsChanged: () => () => {} } };
    Element.prototype.scrollIntoView = () => {}; // jsdom has none; the highlighted row is scrolled to
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });
  const mountStrip = () => {
    const root = document.createElement('div'); root.id = 'root'; document.body.appendChild(root); // the list is portaled here
    return render(
    <ArtifactProvider value={{ state: {} as any, dispatch: vi.fn() } as any}>
      <SessionStrip sessions={[chat('a'), chat('b')]} activeSessionId="a" onSelectSession={vi.fn()} onCreateSession={vi.fn()}
        onCloseSession={vi.fn()} onOpenResumeBrowser={vi.fn()} onReorderSessions={vi.fn()} />
    </ArtifactProvider>,
    { container: root },
    );
  };

  it('opens the chat list on a plain hold', () => {
    mountStrip();
    hold(); wait();
    expect(listOpen()).toBe(true);
  });

  it('stays closed when Shift was for a click or a scroll', () => {
    mountStrip();
    for (const gesture of [() => fireEvent.mouseDown(document.body), () => fireEvent.wheel(document.body)]) {
      hold();
      act(() => { gesture(); });
      wait();
      expect(listOpen()).toBe(false);
      act(() => { fireEvent.keyUp(window, { key: 'Shift' }); });
    }
  });

  // Windows repeats a held key: a repeat must neither start the hold again nor close an open list.
  it('ignores the repeats of a held Shift', () => {
    mountStrip();
    const repeat = () => act(() => { fireEvent.keyDown(window, { key: 'Shift', repeat: true }); });
    hold();
    act(() => { fireEvent.mouseDown(document.body); });
    repeat(); wait();
    expect(listOpen()).toBe(false);
    act(() => { fireEvent.keyUp(window, { key: 'Shift' }); });
    hold(); wait();
    repeat();
    expect(listOpen()).toBe(true);
  });

  it('closes and disarms when the window loses focus with Shift down', () => {
    mountStrip();
    hold(); wait();
    act(() => { fireEvent.blur(window); });
    expect(listOpen()).toBe(false);
    expect(fireEvent.keyDown(window, { key: 'ArrowDown' })).toBe(true); // the arrows are no longer taken
  });
});
