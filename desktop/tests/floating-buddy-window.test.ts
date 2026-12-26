import { join } from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { BuddyWindowManager, clampToWorkArea, type BuddyWindowManagerDeps, type BuddyWorkAreaSource } from '../src/main/buddy-window-manager';
import { buildCaption, parseCaption, type BuddyRole } from '../src/shared/buddy-caption';
import { MASCOT_SIZE, CHAT_SIZE, CHAT_SIZE_LARGE, BAR_SIZE } from '../src/main/buddy-bar-geometry';
import { readSource } from './helpers/guard-scope';

// One fake screen and one Electron stand-in for every scenario below.
const { DISPLAY } = vi.hoisted(() => ({
  DISPLAY: {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  },
}));
vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => DISPLAY, getDisplayMatching: () => DISPLAY },
  BrowserWindow: class {},
}));

const SIZE: Record<BuddyRole, { width: number; height: number }> = { mascot: MASCOT_SIZE, chat: CHAT_SIZE, bar: BAR_SIZE };
type Pt = { x: number; y: number };
type Rect = Pt & { width: number; height: number };

/**
 * A stand-in window that models the desktop it sits on. `at` is the window's TRUE position.
 * caption=true is native Wayland with the helper: setBounds does nothing, renaming moves it,
 * and getBounds lies forever with the birth position (the real Wayland behaviour).
 */
function fakeWin(role: BuddyRole, x: number, y: number, caption: boolean, sizeDrift: boolean) {
  const at = { x, y };
  const birth = { x, y };
  const size = { ...SIZE[role] };
  let visible = false;
  const handlers = new Map<string, Array<() => void>>();
  return {
    role, at,
    setBounds: vi.fn((b: Rect) => {
      if (caption) return;
      at.x = b.x; at.y = b.y; size.width = b.width; size.height = b.height;
    }),
    setPosition: vi.fn((nx: number, ny: number) => {
      at.x = nx; at.y = ny;
      // WHY: Electron's position-only round-trip grew the real XWayland chat at 150% scaling.
      if (sizeDrift) size.width += 1;
    }),
    setTitle: vi.fn((t: string) => {
      const p = caption ? parseCaption(t) : null; // the helper, running inside KWin
      if (p) { at.x = p.x; at.y = p.y; }
    }),
    setSize: vi.fn((w: number, h: number) => { size.width = w; size.height = h; }),
    setMinimumSize: vi.fn(), setMaximumSize: vi.fn(),
    getBounds: vi.fn(() => ({ ...(caption ? birth : at), ...size })),
    getPosition: vi.fn(() => [at.x, at.y]),
    isDestroyed: () => false,
    isVisible: () => visible,
    show: vi.fn(() => { visible = true; }),
    showInactive: vi.fn(() => { visible = true; }),
    hide: vi.fn(() => { visible = false; }),
    focus: vi.fn(), moveTop: vi.fn(), destroy: vi.fn(), setIgnoreMouseEvents: vi.fn(),
    on: vi.fn((event: string, fn: () => void) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); }),
    emit: (event: string) => { for (const fn of handlers.get(event) ?? []) fn(); },
    webContents: { send: vi.fn(), on: vi.fn(), once: vi.fn(), id: 7 },
  };
}
type FakeWin = ReturnType<typeof fakeWin>;

/** A stand-in for the taskbar icon: records what the manager asked of it. */
function trayFake(iconAt: Rect | null = null) {
  const t: {
    handlers: Parameters<NonNullable<BuddyWindowManagerDeps['createTray']>>[0] | null;
    attention: boolean[]; destroyed: number; iconAt: Rect | null;
    create: NonNullable<BuddyWindowManagerDeps['createTray']>;
  } = {
    handlers: null,
    attention: [], destroyed: 0, iconAt,
    create: (handlers) => {
      t.handlers = handlers;
      return { setAttention: (n) => { t.attention.push(n); }, bounds: () => t.iconAt, destroy: () => { t.destroyed++; } };
    },
  };
  return t;
}

// WHY: tests fake the clock and leave a manager showing; always hide it and restore real timers.
const liveManagers: BuddyWindowManager[] = [];
afterEach(() => { for (const m of liveManagers.splice(0)) m.hide(); vi.useRealTimers(); });

function harness(opts: {
  caption?: boolean; workArea?: BuddyWorkAreaSource; dock?: 'left' | 'right' | 'top' | 'bottom' | null;
  savedPos?: Pt | null; tray?: ReturnType<typeof trayFake>; nativeSizeDrift?: boolean;
  chatSize?: 'small' | 'large' | null; onWatchedSessionChanged?: () => void;
} = {}) {
  const created: Array<{ variant: BuddyRole; x: number; y: number; title?: string }> = [];
  const wins: Partial<Record<BuddyRole, FakeWin>> = {};
  const saved = { mascot: null as Pt | null, chatSize: opts.chatSize ?? null as 'small' | 'large' | null, dock: opts.dock ?? null };
  const status = vi.fn();
  const registry = { subscribe: vi.fn(), unsubscribe: vi.fn() };
  const deps: BuddyWindowManagerDeps = {
    createBuddyWindow: (variant, o) => {
      created.push({ variant, x: o.x, y: o.y, title: o.title });
      const w = fakeWin(variant, o.x, o.y, !!opts.caption, !!opts.nativeSizeDrift);
      wins[variant] = w;
      return w as unknown as Electron.BrowserWindow;
    },
    getPersistedPosition: () => opts.savedPos ?? null,
    setPersistedPosition: (_k, pos) => { saved.mascot = pos; },
    getPersistedDock: () => saved.dock,
    setPersistedDock: (edge) => { saved.dock = edge; },
    getPersistedChatSize: () => saved.chatSize,
    setPersistedChatSize: (size) => { saved.chatSize = size; },
    registry: registry as never,
    mainWindow: () => null,
    onStatusChanged: status,
    workArea: opts.workArea,
    captionChannelLive: opts.caption ? () => true : undefined,
    createTray: opts.tray?.create,
    onWatchedSessionChanged: opts.onWatchedSessionChanged,
  };
  const manager = new BuddyWindowManager(deps);
  liveManagers.push(manager);
  const all = () => Object.values(wins) as FakeWin[];
  const sentTo = (role: BuddyRole, channel: string) =>
    (wins[role]?.webContents.send.mock.calls ?? []).filter((c) => c[0] === channel).map((c) => c[1]);
  return {
    manager, created, wins, saved, status, registry, sentTo,
    positionCalls: () => all().reduce((n, w) => n + w.setPosition.mock.calls.length + w.setBounds.mock.calls.length, 0),
    titleCalls: () => all().reduce((n, w) => n + w.setTitle.mock.calls.length, 0),
    captionsFor: (role: BuddyRole) => (wins[role]?.setTitle.mock.calls ?? []).map((c) => c[0] as string),
  };
}
type Harness = ReturnType<typeof harness>;

// One long sequence on purpose: the manager is a state machine and several moves only happen from the state the previous one leaves.
function exerciseEveryMove(h: Harness): void {
  vi.useFakeTimers();
  h.manager.show();                    // creates the mascot; a saved dock places him
  h.manager.toggleChat();              // creates the chat AND the button bar; glides the group
  vi.advanceTimersByTime(300);
  h.manager.moveMascot(700, 500);      // ordinary drag: mascot + chat + bar all move
  h.manager.moveMascot(2, 500);        // shove to the left edge with the chat open: put away
  h.manager.moveMascot(600, 400);      // free drag with the chat closed
  h.manager.moveMascot(1, 400);        // drag against the edge: peek
  h.manager.dragEnded();               // release: snap + settle glide
  vi.advanceTimersByTime(300);
  h.manager.toggleChat();              // re-open: re-anchors the chat, repositions the bar
  vi.advanceTimersByTime(300);
}

describe('the buddy on Windows, macOS and Linux/X11 (native placement)', () => {
  it('moves windows the ordinary way, never renames one, and names none at birth', () => {
    const h = harness({ dock: 'bottom' });
    exerciseEveryMove(h);
    expect(h.positionCalls()).toBeGreaterThan(0);
    expect(h.titleCalls()).toBe(0);
    expect(h.created.map((c) => c.variant).sort()).toEqual(['bar', 'chat', 'mascot']);
    for (const c of h.created) expect(c.title).toBeUndefined();
  });

  it('keeps every window at its fixed size through repeated open-close cycles', () => {
    vi.useFakeTimers();
    const h = harness({ nativeSizeDrift: true });
    h.manager.show();
    h.manager.toggleChat();
    for (let cycle = 0; cycle < 20; cycle++) {
      h.manager.toggleChat();
      vi.advanceTimersByTime(200);
      h.manager.toggleChat();
      vi.advanceTimersByTime(400);
      expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
      expect(h.wins.bar!.getBounds()).toMatchObject(BAR_SIZE);
      expect(h.wins.mascot!.getBounds()).toMatchObject(MASCOT_SIZE);
    }
  });

  it('respects a position the window manager adjusted, and saves a Meta+drag it did not start', () => {
    // KDE X11 lets Meta+drag move any window; place() only knows what the app asked for, so the 'move' event keeps that saved.
    vi.useFakeTimers();
    const h = harness();
    h.manager.show();
    const mascot = h.wins.mascot!;
    mascot.at.x = 999; mascot.at.y = 111; // the WM put it somewhere slightly different
    h.manager.moveMascot(700, 500);
    expect(mascot.getBounds).toHaveBeenCalled();
    mascot.at.x = 321; mascot.at.y = 654;
    mascot.emit('move');
    vi.advanceTimersByTime(500); // persistence is debounced
    expect(h.saved.mascot).toEqual({ x: 321, y: 654 });
  });

  it('closing and reopening the chat quickly never lets a stale fade hide it', () => {
    vi.useFakeTimers();
    const h = harness();
    h.manager.show();
    h.manager.toggleChat();
    h.manager.toggleChat();           // close: the fade starts
    vi.advanceTimersByTime(70);
    h.manager.toggleChat();           // reopen mid-fade
    expect(h.sentTo('chat', 'buddy:chat-state').at(-1)).toMatchObject({ visible: true });
    vi.advanceTimersByTime(200);
    expect(h.wins.chat!.isVisible()).toBe(true);
    // The newest close still finishes on its own clock.
    h.manager.toggleChat();           // close
    vi.advanceTimersByTime(70);
    h.manager.toggleChat();           // reopen mid-fade
    h.manager.toggleChat();           // close again: its own 140ms clock starts now
    vi.advanceTimersByTime(71);
    expect(h.wins.chat!.isVisible()).toBe(true);
    vi.advanceTimersByTime(69);
    expect(h.wins.chat!.isVisible()).toBe(false);
  });
});

describe('the buddy on native-Wayland Linux with the helper running (renaming moves windows)', () => {
  it('renames windows instead of moving them on every path, each under its own name', () => {
    const h = harness({ caption: true, dock: 'bottom' });
    exerciseEveryMove(h);
    expect(h.positionCalls()).toBe(0); // a silent, ignored move request would be invisible
    expect(h.titleCalls()).toBeGreaterThan(0);
    for (const role of ['mascot', 'chat', 'bar'] as const) {
      expect(h.captionsFor(role).length).toBeGreaterThan(0);
      for (const caption of h.captionsFor(role)) expect(parseCaption(caption)?.role).toBe(role);
    }
  });

  it('names each window at birth with where it should be, not a moment later', () => {
    // A late name means the helper already decided not to watch it, and the buddy would refuse to move.
    const h = harness({ caption: true });
    exerciseEveryMove(h);
    expect(h.created).toHaveLength(3);
    for (const c of h.created) expect(parseCaption(c.title ?? '')).toEqual({ role: c.variant, x: c.x, y: c.y });
  });

  it('remembers where the buddy is without asking the window, which lies, and saves it', () => {
    vi.useFakeTimers();
    const h = harness({ caption: true });
    h.manager.show();
    h.manager.moveMascot(640, 480);
    expect(parseCaption(h.captionsFor('mascot').at(-1)!)).toMatchObject({ x: 640, y: 480 });
    h.manager.moveMascot(660, 480); // continues from 640,480, not from the window's birth position
    expect(parseCaption(h.captionsFor('mascot').at(-1)!)).toMatchObject({ x: 660, y: 480 });
    h.manager.moveMascot(300, 200);
    vi.advanceTimersByTime(400);
    // The OS never reports a move here, so the saved position must come from place().
    expect(h.saved.mascot).toEqual({ x: 300, y: 200 });
    expect(h.wins.mascot!.on.mock.calls.map((c) => c[0])).not.toContain('move');
  });

  it('refuses a garbage coordinate instead of parking the buddy in the corner', () => {
    const h = harness({ caption: true });
    h.manager.show();
    h.manager.moveMascot(700, 500);
    h.manager.moveMascot(Number.NaN, 500);
    h.manager.moveMascot(700, Number.POSITIVE_INFINITY);
    h.manager.moveMascot(Number.NaN, Number.NaN);
    h.manager.moveMascotFromPointer(Number.NaN, 10);
    const captions = h.captionsFor('mascot');
    expect(captions.length).toBeGreaterThan(0);
    for (const c of captions) expect(parseCaption(c), c).not.toBeNull();
    expect(captions.filter((c) => /NaN|Infinity|@0,0$/.test(c))).toHaveLength(0);
    expect(h.wins.mascot!.at).not.toEqual({ x: 0, y: 0 });
  });

  it('never writes a name either reader would refuse, whatever the coordinates', () => {
    // buildCaption once emitted YC:mascot@1234567,0, which freezes the buddy with nothing logged.
    const extremes = [0, -1, 999999, -999999, 1000000, -1000000, 1234567, 1e21, -1e21, 0.4, -0.6, Number.NaN];
    for (const role of ['mascot', 'chat', 'bar'] as const) {
      for (const x of extremes) for (const y of extremes) {
        const caption = buildCaption(role, x, y);
        expect(parseCaption(caption), caption).not.toBeNull();
        // the helper's own regex, copied from the shipped script
        expect(/^YC:(mascot|chat|bar)@(-?[0-9]{1,6}),(-?[0-9]{1,6})$/.test(caption), caption).toBe(true);
      }
    }
  });
});

describe('dragging in window-local coordinates', () => {
  const START = { x: 400, y: 300 };
  const GRAB = { x: 40, y: 40 };
  // 20 frames of a slow, straight drag down and to the right.
  const PATH = Array.from({ length: 20 }, (_, i) => ({ x: START.x + GRAB.x + i * 7, y: START.y + GRAB.y + i * 5 }));

  // WHY: on Wayland a page asked for the finger's SCREEN position is told its window is at 0,0 forever, so the buddy once
  // bounced between two points every frame. The finger offset is computed from the window's TRUE place, as a real window would.
  function drag(h: Harness, path: Pt[]): Pt[] {
    const seen: Pt[] = [];
    for (const finger of path) {
      const here = h.wins.mascot!.at;
      h.manager.moveMascotFromPointer(finger.x - here.x - GRAB.x, finger.y - here.y - GRAB.y);
      seen.push({ ...h.wins.mascot!.at });
    }
    return seen;
  }

  it.each([
    ['Wayland, moved by the helper', true],
    ['Windows / macOS / X11, moved by the OS', false],
  ])('on %s the buddy sits exactly under the finger every frame, never backwards, still when it is still', (_l, caption) => {
    const h = harness({ caption, savedPos: START });
    h.manager.show();
    const seen = drag(h, PATH);
    expect(seen).toEqual(PATH.map((f) => ({ x: f.x - GRAB.x, y: f.y - GRAB.y })));
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].x).toBeGreaterThan(seen[i - 1].x);
      expect(seen[i].y).toBeGreaterThan(seen[i - 1].y);
    }
    const last = PATH.at(-1)!;
    const still = drag(h, Array.from({ length: 5 }, () => last));
    expect(new Set(still.map((p) => `${p.x},${p.y}`)).size).toBe(1);
  });

  it('ignores a cursor offset that is not a number', () => {
    const h = harness({ caption: true, savedPos: START });
    h.manager.show();
    h.manager.moveMascotFromPointer(Number.NaN, 10);
    h.manager.moveMascotFromPointer(10, Number.POSITIVE_INFINITY);
    expect(h.wins.mascot!.at).toEqual(START);
  });
});

describe('the usable screen area', () => {
  /** A stand-in for the desktop lookup, with a hand-held settle. */
  function fakeArea(rect: Rect, startsReady: boolean) {
    let settled = startsReady;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const refresh = vi.fn(() => (settled ? Promise.resolve() : gate.then(() => { settled = true; })));
    return { get ready() { return settled; }, refresh, areaFor: () => ({ rect, resolved: true }), settle: () => { release(); } };
  }
  const TASKBAR = { x: 0, y: 0, width: 1920, height: 1028 }; // the desktop reserves 52px for the taskbar
  const RESTING_Y = 1028 - MASCOT_SIZE.height - 24;

  it('places the buddy against the desktop answer, not Electron, and keeps him inside it while dragged', () => {
    const area = fakeArea(TASKBAR, true);
    const h = harness({ caption: true, workArea: area });
    h.manager.show();
    expect(h.created[0].y).toBe(RESTING_Y);
    h.manager.moveMascot(500, 5000);
    expect(parseCaption(h.captionsFor('mascot').at(-1)!)!.y).toBe(1028 - MASCOT_SIZE.height);
    // A drag re-asks the desktop once per gesture, not once per frame.
    const asked = area.refresh.mock.calls.length;
    h.manager.moveMascot(510, 5000);
    expect(area.refresh.mock.calls.length).toBe(asked);
    h.manager.dragEnded();
    h.manager.moveMascot(520, 400);
    expect(area.refresh.mock.calls.length).toBe(asked + 1);
  });

  it('builds no window until that answer has arrived, and never twice', async () => {
    // This stops the first buddy a user sees from standing on the taskbar for the whole session.
    const area = fakeArea(TASKBAR, false);
    const h = harness({ workArea: area });
    h.manager.show();
    h.manager.show(); // a second ask must not queue a second buddy
    expect(h.created).toHaveLength(0);
    area.settle();
    await vi.waitFor(() => expect(h.created).toHaveLength(1));
    expect(h.created[0].y).toBe(RESTING_Y);
  });

  it('does not bring the buddy back if he is switched off during the wait', async () => {
    const area = fakeArea(TASKBAR, false);
    const h = harness({ workArea: area });
    h.manager.show();
    h.manager.hide();
    area.settle();
    // Settle: let every queued continuation run; a buddy that was going to be built would be built by now.
    await new Promise((r) => setImmediate(r));
    expect(h.created).toHaveLength(0);
  });

  it('uses Electron\'s own number, synchronously, when no source is supplied', () => {
    const h = harness();
    h.manager.show();
    expect(h.created[0].y).toBe(1080 - MASCOT_SIZE.height - 24);
  });

  it('keeps a saved spot on screen: clamps a position left off the screen', () => {
    const h = harness({ savedPos: { x: 5000, y: -400 } });
    h.manager.show();
    expect(h.created[0]).toMatchObject({ x: 1920 - MASCOT_SIZE.width, y: 0 });
    const wa = { x: 0, y: 0, width: 1920, height: 1080 };
    const size = { width: 80, height: 80 };
    expect(clampToWorkArea({ x: 100, y: 100 }, size, wa)).toEqual({ x: 100, y: 100 });
    expect(clampToWorkArea({ x: 1900, y: 1060 }, size, wa)).toEqual({ x: 1840, y: 1000 });
    expect(clampToWorkArea({ x: -50, y: -50 }, size, wa)).toEqual({ x: 0, y: 0 });
    expect(clampToWorkArea({ x: 1900, y: 100 }, size, { ...wa, x: 1920 })).toEqual({ x: 1920, y: 100 });
  });
});

describe('turning the screen', () => {
  // The desktop pushes each window back on screen by itself and the app is never told where.
  const rect = { x: 0, y: 0, width: 1920, height: 1080 };
  const area: BuddyWorkAreaSource = { ready: true, refresh: () => Promise.resolve(), areaFor: () => ({ rect: { ...rect }, resolved: true }) };
  const last = (h: Harness, role: BuddyRole) =>
    parseCaption(h.captionsFor(role).at(-1) ?? h.created.filter((c) => c.variant === role).at(-1)!.title!)!;
  const turn = () => Object.assign(rect, { width: 1080, height: 1920 });
  afterEach(() => { Object.assign(rect, { width: 1920, height: 1080 }); });

  it('lays the mascot, chat and strip out together, exactly where reopening the chat would put them', () => {
    vi.useFakeTimers();
    const h = harness({ caption: true, workArea: area, savedPos: { x: 1700, y: 900 } });
    h.manager.show();
    h.manager.toggleChat();
    vi.advanceTimersByTime(300);
    turn();
    h.manager.screenChanged();
    const m = last(h, 'mascot'), c = last(h, 'chat'), b = last(h, 'bar');
    expect(m.x + MASCOT_SIZE.width).toBeLessThanOrEqual(1080);
    expect(c.x + CHAT_SIZE.width).toBeLessThanOrEqual(1080);
    expect(b.x + BAR_SIZE.width).toBeLessThanOrEqual(1080);
    // The chat was moved by the turn, so it is told to grow back in rather than re-open.
    expect(h.sentTo('chat', 'buddy:chat-state').at(-1)).toMatchObject({ visible: true, resize: 'in' });
    h.manager.toggleChat();
    vi.advanceTimersByTime(300);
    h.manager.toggleChat();
    vi.advanceTimersByTime(300);
    expect([last(h, 'mascot'), last(h, 'chat'), last(h, 'bar')]).toEqual([m, c, b]);
  });

  it('moves every window even when its spot is unchanged, but does nothing when the screen did not change', () => {
    vi.useFakeTimers();
    const h = harness({ caption: true, workArea: area, savedPos: { x: 200, y: 200 } });
    h.manager.show();
    vi.advanceTimersByTime(300);
    const at = last(h, 'mascot');
    const before = h.titleCalls();
    h.manager.screenChanged(); // KDE fires this three times whenever any window appears
    expect(h.titleCalls()).toBe(before);
    turn();
    h.manager.screenChanged();
    // A title the helper has not seen, then the real one: two changes, so it moves.
    const caps = h.captionsFor('mascot');
    expect(caps.at(-2)).toBe(buildCaption('mascot', at.x, at.y + 1));
    expect(caps.at(-1)).toBe(buildCaption('mascot', at.x, at.y));
  });
});

describe('the taskbar-icon style', () => {
  it('shows an icon and no mascot; the icon opens the chat by it with the bar hanging under', () => {
    const tray = trayFake({ x: 1800, y: 1050, width: 24, height: 24 });
    const h = harness({ tray });
    h.manager.show('tray');
    expect(h.wins.mascot).toBeUndefined();
    expect(h.manager.getStatus()).toMatchObject({ visible: true, style: 'tray' });
    tray.handlers!.onToggleChat();
    const chat = h.created.find((c) => c.variant === 'chat')!;
    expect(chat.x).toBe(1920 - CHAT_SIZE.width); // centred on the icon, clamped on screen
    expect(chat.y + CHAT_SIZE.height + BAR_SIZE.height).toBeLessThanOrEqual(1080);
    expect(chat.y + CHAT_SIZE.height + BAR_SIZE.height).toBeGreaterThan(1080 - 20);
    const states = h.sentTo('bar', 'buddy:bar-state') as Array<{ under: boolean }>;
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((s) => s.under === true)).toBe(true);
  });

  it('puts a red dot on the icon while something needs you, and swaps for the mascot, never both', () => {
    const tray = trayFake();
    const h = harness({ tray });
    h.manager.show('tray');
    h.manager.setAttentionNeeded(true);
    h.manager.setAttentionNeeded(false);
    expect(tray.attention).toEqual([false, true, false]);
    tray.handlers!.onSwitchToFloating();
    expect(tray.destroyed).toBe(1);
    expect(h.wins.mascot).toBeDefined();
    expect(h.manager.getStatus()).toMatchObject({ visible: true, style: 'floating' });
  });

  it('a screen that changes shape moves the chat and its row back to the icon', () => {
    const tray = trayFake({ x: 1800, y: 1050, width: 24, height: 24 });
    const h = harness({ tray });
    h.manager.show('tray');
    tray.handlers!.onToggleChat();
    const home = { chat: { ...h.wins.chat!.at }, bar: { ...h.wins.bar!.at } };
    h.wins.chat!.at.x = 10; h.wins.chat!.at.y = 10;
    h.wins.bar!.at.x = 700; h.wins.bar!.at.y = 20;
    h.manager.screenChanged();
    expect({ chat: h.wins.chat!.at, bar: h.wins.bar!.at }).toEqual(home);
  });

  it('falls back to the floating mascot where no icon can be made', () => {
    const h = harness();
    h.manager.show('tray');
    expect(h.wins.mascot).toBeDefined();
    expect(h.manager.getStatus().style).toBe('floating');
  });
});

describe('the chat\'s two sizes', () => {
  it('Bigger chat and Smaller chat keep the button row against the chat', () => {
    vi.useFakeTimers();
    const tray = trayFake({ x: 1800, y: 0, width: 24, height: 24 });
    const h = harness({ tray });
    h.manager.show('tray');
    tray.handlers!.onToggleChat();
    for (const size of [CHAT_SIZE_LARGE, CHAT_SIZE]) {
      h.manager.toggleChatSize();
      vi.advanceTimersByTime(500);
      expect(h.wins.bar!.at.y).toBe(h.wins.chat!.at.y + size.height);
      expect(h.wins.bar!.at.x).toBe(h.wins.chat!.at.x + Math.round((size.width - BAR_SIZE.width) / 2));
    }
  });

  it('switches an open chat to large and back in a fade, remembers it, and tells the chat and the bar', () => {
    vi.useFakeTimers();
    const h = harness();
    h.manager.show();
    h.manager.toggleChat();
    h.manager.toggleChat(); // close so the bar exists and is re-created on the next open
    vi.advanceTimersByTime(200);
    h.manager.toggleChat();
    expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
    // The cue says which side the buddy is on, so the chat grows out of him.
    expect(['above', 'below']).toContain((h.sentTo('chat', 'buddy:chat-state').at(-1) as { mascot: string }).mascot);
    h.manager.toggleChatSize();
    // First the panel fades out and the window has not changed yet...
    expect(h.sentTo('chat', 'buddy:chat-state').at(-1)).toEqual({ visible: true, resize: 'out' });
    expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
    // ...then, while it is invisible, the window changes and the panel grows back in.
    vi.advanceTimersByTime(100);
    expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE_LARGE);
    expect(h.sentTo('chat', 'buddy:chat-state').at(-1)).toMatchObject({ visible: true, resize: 'in' });
    expect(h.saved.chatSize).toBe('large');
    expect(h.sentTo('chat', 'buddy:chat-size').at(-1)).toBe('large');
    expect(h.sentTo('bar', 'buddy:chat-size').at(-1)).toBe('large');
    h.manager.toggleChatSize();
    vi.advanceTimersByTime(100);
    expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
    expect(h.saved.chatSize).toBe('small');
    // Lowering the limits first is what lets Linux shrink the window.
    expect(h.wins.chat!.setMinimumSize).toHaveBeenLastCalledWith(CHAT_SIZE.width, CHAT_SIZE.height);
    expect(h.wins.chat!.setMaximumSize).toHaveBeenLastCalledWith(CHAT_SIZE.width, CHAT_SIZE.height);
  });

  it('opens at the remembered large size, and on the rename channel the chat resizes itself', () => {
    expect((() => { const h = harness({ chatSize: 'large' }); h.manager.show(); h.manager.toggleChat(); return h.wins.chat!.getBounds(); })()).toMatchObject(CHAT_SIZE_LARGE);
    vi.useFakeTimers();
    const h = harness({ caption: true });
    h.manager.show();
    h.manager.toggleChat();
    h.manager.toggleChatSize();
    vi.advanceTimersByTime(100);
    expect(h.wins.chat!.setSize).toHaveBeenLastCalledWith(CHAT_SIZE_LARGE.width, CHAT_SIZE_LARGE.height);
  });
});

describe('the session the buddy chat shows, and putting the buddy away', () => {
  it('the viewed session counts as watched only while the chat is open, and each open or switch is announced', () => {
    vi.useFakeTimers();
    const announced = vi.fn();
    const h = harness({ onWatchedSessionChanged: announced });
    h.manager.show();
    h.manager.setViewedSession('s1');
    expect(h.manager.watchedSession()).toBeNull(); // chosen but not on screen: a reply now has not been seen
    h.manager.toggleChat();
    expect(h.manager.watchedSession()).toBe('s1');
    expect(h.registry.subscribe).toHaveBeenCalledWith('s1', 7);
    announced.mockClear();
    h.manager.setViewedSession('s2');
    expect(h.manager.watchedSession()).toBe('s2');
    expect(announced).toHaveBeenCalledTimes(1);
    expect(h.registry.unsubscribe).toHaveBeenCalledWith('s1', 7);
    h.manager.toggleChat(); // close
    expect(h.manager.watchedSession()).toBeNull();
    announced.mockClear();
    h.manager.toggleChat(); // re-open: the owner window hears again
    vi.advanceTimersByTime(300);
    expect(h.manager.watchedSession()).toBe('s2');
    expect(announced).toHaveBeenCalled();
  });

  it('shoving the buddy to an edge with the chat open closes it and tucks him in; the dock survives a restart', () => {
    vi.useFakeTimers();
    const h = harness();
    h.manager.show();
    h.manager.toggleChat();
    vi.advanceTimersByTime(300);
    h.manager.moveMascot(0, 500);
    expect(h.sentTo('chat', 'buddy:chat-state').at(-1)).toEqual({ visible: false });
    expect(h.sentTo('mascot', 'buddy:mascot-state').at(-1)).toMatchObject({ mode: 'peeking', edge: 'left' });
    expect(h.saved.dock).toBe('left');
    vi.advanceTimersByTime(300);
    expect(h.wins.chat!.isVisible()).toBe(false);
    // A new run with that saved edge puts him back flush against it, still tucked in.
    const again = harness({ dock: 'left' });
    again.manager.show();
    expect(again.wins.mascot!.at.x).toBeLessThanOrEqual(0);
    expect(again.sentTo('mascot', 'buddy:mascot-state').at(-1)).toMatchObject({ mode: 'peeking', edge: 'left' });
  });

  it('hiding for this run takes every window down, and any show brings him back', () => {
    vi.useFakeTimers();
    const h = harness();
    h.manager.show();
    h.manager.toggleChat();
    const wins = Object.values(h.wins) as FakeWin[];
    h.manager.dismiss();
    for (const w of wins) expect(w.destroy).toHaveBeenCalled();
    expect(h.manager.getStatus()).toEqual({ dismissed: true, visible: false, style: 'floating' });
    expect(h.status).toHaveBeenLastCalledWith({ dismissed: true, visible: false, style: 'floating' });
    h.manager.show();
    expect(h.manager.getStatus()).toMatchObject({ dismissed: false, visible: true });
  });
});

describe('a buddy window that crashes', () => {
  it.each(['mascot', 'chat', 'bar'] as const)('%s crash reads as "hidden until restart", which offers Show now', (role) => {
    const h = harness();
    h.manager.show();
    h.manager.toggleChat();
    const [, gone] = h.wins[role]!.webContents.on.mock.calls.find((c: unknown[]) => c[0] === 'render-process-gone')!;
    gone({}, { reason: 'crashed' });
    expect(h.manager.getStatus()).toMatchObject({ visible: false, dismissed: true });
  });
});

describe('where the buddy position comes from (source scans a rule cannot express)', () => {
  const lines = readSource(join(__dirname, '../src/main/buddy-window-manager.ts')).split(/\r?\n/);
  const code = (re: RegExp) => lines.map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => re.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));

  it('every write site and creation site is still there, and windows are built in one place', () => {
    // A deleted write path is invisible to behaviour tests (other paths keep totals non-zero), so count the call sites.
    expect(code(/this\.place\(/)).toHaveLength(15);
    expect(code(/this\.create\(/)).toHaveLength(3);
    const built = code(/this\.deps\.createBuddyWindow\(/);
    expect(built).toHaveLength(1);
    expect(built[0].n).toBeGreaterThan(lines.findIndex((l) => l.includes('private create(role: BuddyRole')));
  });

  it('only rectOf asks a window where it is, plus one marked move listener; one marked raw work-area read', () => {
    const start = lines.findIndex((l) => l.includes('private rectOf(win: BrowserWindow)')) + 1;
    const end = lines.findIndex((l, i) => i + 1 > start && l === '  }') + 1;
    expect(start).toBeGreaterThan(0);
    const hits = code(/\.(getBounds|getPosition)\(/);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.filter(({ l }) => l.includes('sanctioned-real-bounds'))).toHaveLength(1);
    expect(hits.filter(({ n, l }) => (n < start || n > end) && !l.includes('sanctioned-real-bounds')).map((h) => h.n)).toEqual([]);
    const raw = code(/\.workArea\b/).filter(({ l }) => !/deps\.workArea/.test(l));
    expect(raw.map((h) => h.l.trim())).toEqual(['if (!source) return display.workArea; // sanctioned-raw-work-area']);
  });
});
