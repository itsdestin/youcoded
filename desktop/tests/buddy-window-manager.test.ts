import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BuddyWindowManager, clampToWorkArea, type BuddyWindowManagerDeps, type BuddyWorkAreaSource } from '../src/main/buddy-window-manager';
import { buildCaption, parseCaption, type BuddyRole } from '../src/shared/buddy-caption';
import { MASCOT_SIZE, CHAT_SIZE, CHAT_SIZE_LARGE, BAR_SIZE } from '../src/main/buddy-bar-geometry';
import { WorkAreaResolver } from '../src/main/buddy-work-area';
import { readSource } from './helpers/guard-scope';

// One fake display and one Electron stand-in, shared by every section below.
const { DISPLAY } = vi.hoisted(() => ({
  DISPLAY: {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    // What Electron reports. On Wayland this is a lie by 52-ish pixels, which is
    // what the work-area source exists to correct.
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  },
}));

vi.mock('electron', () => ({
  screen: {
    getPrimaryDisplay: () => DISPLAY,
    getDisplayMatching: () => DISPLAY,
  },
  BrowserWindow: class {},
}));

const SIZE: Record<BuddyRole, { width: number; height: number }> = {
  mascot: MASCOT_SIZE,
  chat: CHAT_SIZE,
  bar: BAR_SIZE,
};

// ─── The caption channel ─────────────────────────────────────────────────────

/** The caption channel: on native Wayland an app cannot move its own windows, so it renames them
 *  ("YC:mascot@480,900") and a desktop helper moves them. Pins that every move goes through the ONE method
 *  that chooses (read from source), and that it renames only on Wayland-with-helper. */

type FakeWin = ReturnType<typeof fakeWin>;

/** A stand-in BrowserWindow that remembers where it was put, so the
 *  non-Wayland path (which really does ask the window where it is) can be
 *  exercised honestly. */
function fakeWin(role: BuddyRole, x: number, y: number, nativeSizeDrift = false) {
  const at = { x, y };
  const size = { ...SIZE[role] };
  let visible = false;
  // Real handlers, so a test can fire the platform events the manager listens
  // for — 'move' in particular, which is how a window-manager-initiated move
  // (Meta+drag on KDE X11) reaches persistence off the caption path.
  const handlers = new Map<string, Array<(...a: unknown[]) => void>>();
  return {
    role,
    at,
    setPosition: vi.fn((nx: number, ny: number) => {
      at.x = nx; at.y = ny;
      // WHY: Electron's position-only round-trip grew the real XWayland chat
      // at 150% scaling. Model native drift, not a CSS/zoom change.
      if (nativeSizeDrift) size.width += 1;
    }),
    setBounds: vi.fn((bounds: { x: number; y: number; width: number; height: number }) => {
      at.x = bounds.x; at.y = bounds.y;
      size.width = bounds.width; size.height = bounds.height;
    }),
    setTitle: vi.fn(),
    setSize: vi.fn((w: number, h: number) => { size.width = w; size.height = h; }),
    setMinimumSize: vi.fn(),
    setMaximumSize: vi.fn(),
    getBounds: vi.fn(() => ({ ...at, ...size })),
    getPosition: vi.fn(() => [at.x, at.y]),
    isDestroyed: () => false,
    isVisible: () => visible,
    show: vi.fn(() => { visible = true; }),
    showInactive: vi.fn(() => { visible = true; }),
    hide: vi.fn(() => { visible = false; }),
    focus: vi.fn(),
    moveTop: vi.fn(),
    destroy: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    on: vi.fn((event: string, fn: (...a: unknown[]) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    }),
    emit: (event: string) => { for (const fn of handlers.get(event) ?? []) fn(); },
    moveTo: (nx: number, ny: number) => { at.x = nx; at.y = ny; },
    webContents: { send: vi.fn(), on: vi.fn(), once: vi.fn(), id: 7 },
  };
}

/** A stand-in for buddy-tray.ts: records what the manager asked of the icon. */
interface TrayFake {
  create: NonNullable<BuddyWindowManagerDeps['createTray']>;
  handlers: Parameters<NonNullable<BuddyWindowManagerDeps['createTray']>>[0] | null;
  attention: boolean[];
  destroyed: number;
  iconAt: { x: number; y: number; width: number; height: number } | null;
}
function trayFake(iconAt: TrayFake['iconAt'] = null): TrayFake {
  const t: TrayFake = {
    handlers: null, attention: [], destroyed: 0, iconAt,
    create: (handlers) => {
      t.handlers = handlers;
      return {
        setAttention: (n) => { t.attention.push(n); },
        bounds: () => t.iconAt,
        destroy: () => { t.destroyed++; },
      };
    },
  };
  return t;
}

interface Harness {
  manager: BuddyWindowManager;
  created: Array<{ variant: BuddyRole; x: number; y: number; title?: string }>;
  wins: Partial<Record<BuddyRole, FakeWin>>;
  saved: { mascot: { x: number; y: number } | null; chatSize: 'small' | 'large' | null };
  /** Every native placement call made by any buddy window. */
  positionCalls: () => number;
  /** Every setTitle call made by any buddy window. */
  titleCalls: () => number;
  captionsFor: (role: BuddyRole) => string[];
}

function harness(opts: {
  caption?: boolean;
  workArea?: BuddyWorkAreaSource;
  dock?: 'left' | 'right' | 'top' | 'bottom' | null;
  savedPos?: { x: number; y: number } | null;
  tray?: TrayFake;
  nativeSizeDrift?: boolean;
  chatSize?: 'small' | 'large' | null;
  onWatchedSessionChanged?: () => void;
} = {}): Harness {
  const created: Harness['created'] = [];
  const wins: Partial<Record<BuddyRole, FakeWin>> = {};
  const saved: Harness['saved'] = { mascot: null, chatSize: opts.chatSize ?? null };
  let dock = opts.dock ?? null;

  const deps: BuddyWindowManagerDeps = {
    createBuddyWindow: (variant, o) => {
      created.push({ variant, x: o.x, y: o.y, title: o.title });
      const w = fakeWin(variant, o.x, o.y, opts.nativeSizeDrift);
      wins[variant] = w;
      return w as unknown as Electron.BrowserWindow;
    },
    getPersistedPosition: () => opts.savedPos ?? null,
    setPersistedPosition: (_k, pos) => { saved.mascot = pos; },
    getPersistedDock: () => dock,
    setPersistedDock: (edge) => { dock = edge; },
    getPersistedChatSize: () => saved.chatSize,
    setPersistedChatSize: (size) => { saved.chatSize = size; },
    registry: { subscribe: vi.fn(), unsubscribe: vi.fn() } as never,
    mainWindow: () => null,
    onStatusChanged: vi.fn(),
    workArea: opts.workArea,
    captionChannelLive: opts.caption ? () => true : undefined,
    createTray: opts.tray ? opts.tray.create : undefined,
    onWatchedSessionChanged: opts.onWatchedSessionChanged,
  };

  const all = () => Object.values(wins) as FakeWin[];
  return {
    manager: new BuddyWindowManager(deps),
    created,
    wins,
    saved,
    positionCalls: () => all().reduce((n, w) => n + w.setPosition.mock.calls.length + w.setBounds.mock.calls.length, 0),
    titleCalls: () => all().reduce((n, w) => n + w.setTitle.mock.calls.length, 0),
    captionsFor: (role) => (wins[role]?.setTitle.mock.calls ?? []).map((c) => c[0] as string),
  };
}

/** Every way the buddy moves, as one sequence: several moves only happen from a state the previous one
 *  leaves. */
function exerciseEveryMove(h: Harness): void {
  vi.useFakeTimers();
  try {
    h.manager.show();                    // creates the mascot; docked restore places him
    h.manager.toggleChat();              // creates the chat AND the button bar; glides the group
    vi.advanceTimersByTime(300);         // run the glide animation to its end
    h.manager.moveMascot(700, 500);      // ordinary drag: mascot + chat + bar all move
    h.manager.moveMascot(2, 500);        // shove to the left edge with the chat open: put away
    h.manager.moveMascot(600, 400);      // free drag with the chat closed
    h.manager.moveMascot(1, 400);        // drag against the edge: peek
    h.manager.dragEnded();               // release: snap + settle glide
    vi.advanceTimersByTime(300);
    h.manager.toggleChat();              // re-open: re-anchors the chat, repositions the bar
    vi.advanceTimersByTime(300);
  } finally {
    vi.useRealTimers();
  }
}

describe('the caption channel', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  describe('every write and every window creation goes through one place', () => {
    // A new move path calling setPosition directly would silently stop the Wayland buddy. "No move API outside
    // place()" and "setTitle in one place" are ast-grep buddy-window-move-only-in-place; the counts below stay
    // text reads because a rule cannot require a number.
    const SRC = readSource(join(__dirname, '../src/main/buddy-window-manager.ts'));
    const lines = SRC.split('\n');

    it('every one of the fifteen write sites and three creation sites is still there', () => {
      // Counts the place() calls, so a DELETED write path is loud: behaviour tests miss it because other paths
      // keep totals non-zero.
      const calls = (re: RegExp): number =>
        lines.filter((l) => re.test(l) && !l.trimStart().startsWith('//')).length;
      expect(calls(/this\.place\(/)).toBe(15);
      expect(calls(/this\.create\(/)).toBe(3);
    });

    it('the three windows are built in exactly one place, inside create()', () => {
      // WHY still a text read: "exactly one" createBuddyWindow call site is a
      // count, which a rule (it reports shapes, not totals) cannot assert.
      const hits = lines
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => /this\.deps\.createBuddyWindow\(/.test(l));
      expect(hits).toHaveLength(1);
      const createStart = lines.findIndex((l) => l.includes('private create(role: BuddyRole'));
      expect(createStart).toBeGreaterThan(-1);
      expect(hits[0].i).toBeGreaterThan(createStart);
    });
  });

  describe('on Windows, macOS and Linux/X11 — native placement', () => {
    it('keeps the chat and bar at their fixed sizes through repeated open-close cycles', () => {
      vi.useFakeTimers();
      const h = harness({ nativeSizeDrift: true });
      try {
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
      } finally {
        h.manager.hide();
        vi.useRealTimers();
      }
    });

    it('reopens during the close fade without a stale hide closing it later', () => {
      vi.useFakeTimers();
      const h = harness();
      try {
        h.manager.show();
        h.manager.toggleChat();
        h.manager.toggleChat();
        vi.advanceTimersByTime(70);
        h.manager.toggleChat();
        expect(h.wins.chat!.webContents.send).toHaveBeenLastCalledWith('buddy:chat-state', expect.objectContaining({ visible: true }));
        vi.advanceTimersByTime(200);
        expect(h.wins.chat!.isVisible()).toBe(true);
      } finally {
        h.manager.hide();
        vi.useRealTimers();
      }
    });

    it('lets the newest close finish its own fade after a rapid reopen', () => {
      vi.useFakeTimers();
      const h = harness();
      try {
        h.manager.show();
        h.manager.toggleChat();
        h.manager.toggleChat();
        vi.advanceTimersByTime(70);
        h.manager.toggleChat();
        h.manager.toggleChat();
        vi.advanceTimersByTime(71);
        expect(h.wins.chat!.isVisible()).toBe(true);
        vi.advanceTimersByTime(69);
        expect(h.wins.chat!.isVisible()).toBe(false);
      } finally {
        h.manager.hide();
        vi.useRealTimers();
      }
    });

    it('moves windows the ordinary way and never renames one', () => {
      const h = harness({ dock: 'bottom' });
      exerciseEveryMove(h);
      expect(h.positionCalls()).toBeGreaterThan(0);
      expect(h.titleCalls()).toBe(0);
    });

    it('builds all three windows with no caption, so their names are untouched', () => {
      const h = harness({ dock: 'bottom' });
      exerciseEveryMove(h);
      expect(h.created.map((c) => c.variant).sort()).toEqual(['bar', 'chat', 'mascot']);
      for (const c of h.created) expect(c.title).toBeUndefined();
    });

    it('still asks the window where it is, so an OS-adjusted position is respected', () => {
      const h = harness();
      h.manager.show();
      const mascot = h.wins.mascot!;
      // Pretend the window manager put the window somewhere slightly different
      // from where we asked — which really happens on X11.
      mascot.at.x = 999;
      mascot.at.y = 111;
      h.manager.moveMascot(700, 500);
      expect(mascot.getBounds).toHaveBeenCalled();
    });
  });

  describe('on native-Wayland Linux with the helper running', () => {
    it('renames windows instead of moving them, on every single path', () => {
      const h = harness({ caption: true, dock: 'bottom' });
      exerciseEveryMove(h);
      // The one that matters: not a single silent, ignored move request.
      expect(h.positionCalls()).toBe(0);
      expect(h.titleCalls()).toBeGreaterThan(0);
    });

    it('renames all three windows, each under its own name', () => {
      const h = harness({ caption: true, dock: 'bottom' });
      exerciseEveryMove(h);
      for (const role of ['mascot', 'chat', 'bar'] as const) {
        const captions = h.captionsFor(role);
        expect(captions.length).toBeGreaterThan(0);
        for (const caption of captions) {
          expect(parseCaption(caption)?.role).toBe(role);
        }
      }
    });

    it('names each window at birth, not a moment later', () => {
      // If the name arrived late the helper would already have decided not to
      // watch that window, and the buddy would appear and refuse to move.
      const h = harness({ caption: true });
      exerciseEveryMove(h);
      expect(h.created).toHaveLength(3);
      for (const c of h.created) {
        const parsed = parseCaption(c.title ?? '');
        expect(parsed).not.toBeNull();
        expect(parsed!.role).toBe(c.variant);
        expect(parsed!.x).toBe(c.x);
        expect(parsed!.y).toBe(c.y);
      }
    });

    it('remembers where the buddy is without asking the window, which would lie', () => {
      const h = harness({ caption: true });
      h.manager.show();
      const mascot = h.wins.mascot!;
      // What Wayland really does: the window reports the position it was born
      // at, forever, no matter how many times it has actually moved.
      mascot.getBounds.mockReturnValue({ x: 0, y: 0, ...MASCOT_SIZE });
      h.manager.moveMascot(640, 480);
      const last = h.captionsFor('mascot').at(-1)!;
      expect(parseCaption(last)).toMatchObject({ x: 640, y: 480 });
      // The next move must continue from 640,480 — not from the window's lie.
      h.manager.moveMascot(660, 480);
      expect(parseCaption(h.captionsFor('mascot').at(-1)!)).toMatchObject({ x: 660, y: 480 });
    });

    it('saves the buddy’s position even though the OS never reports a move', () => {
      // Today this is silently broken on Linux: the "window moved" event never
      // fires for a move the desktop made, so the position was never saved.
      vi.useFakeTimers();
      try {
        const h = harness({ caption: true });
        h.manager.show();
        h.manager.moveMascot(300, 200);
        vi.advanceTimersByTime(400);
        expect(h.saved.mascot).toEqual({ x: 300, y: 200 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('the usable screen area', () => {
    /** A stand-in for the real lookup, with a hand-held settle. */
    function fakeArea(rect: { x: number; y: number; width: number; height: number }, startsReady: boolean) {
      let settled = startsReady;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      return {
        get ready() { return settled; },
        refresh: () => (settled ? Promise.resolve() : gate.then(() => { settled = true; })),
        areaFor: () => ({ rect, resolved: true }),
        settle: () => { release(); },
      };
    }

    it('places the buddy against the desktop’s answer, not Electron’s', () => {
      // Electron says the screen is 1080 tall; the desktop has reserved 52px at
      // the bottom for the taskbar. The buddy must sit above the taskbar.
      const area = fakeArea({ x: 0, y: 0, width: 1920, height: 1028 }, true);
      const h = harness({ workArea: area });
      h.manager.show();
      expect(h.created[0].y).toBe(1028 - MASCOT_SIZE.height - 24);
    });

    it('does not build a single window until that answer has arrived', async () => {
      // R4-F5. This is the guard that stops the very first buddy a user ever
      // sees standing on top of the taskbar, covering the clock — with nothing
      // in the app able to notice or correct it for the rest of the session.
      const area = fakeArea({ x: 0, y: 0, width: 1920, height: 1028 }, false);
      const h = harness({ workArea: area });
      h.manager.show();
      expect(h.created).toHaveLength(0);
      h.manager.show(); // a second ask must not queue a second buddy either
      expect(h.created).toHaveLength(0);

      area.settle();
      await vi.waitFor(() => expect(h.created).toHaveLength(1));
      expect(h.created[0].y).toBe(1028 - MASCOT_SIZE.height - 24);
    });

    it('does not bring the buddy back if he is switched off during the wait', async () => {
      const area = fakeArea({ x: 0, y: 0, width: 1920, height: 1028 }, false);
      const h = harness({ workArea: area });
      h.manager.show();
      h.manager.hide();
      area.settle();
      // Let every queued continuation run — this is a flush, not a wait: if the
      // buddy were going to be built, it would have been built by now.
      await new Promise((r) => setImmediate(r));
      expect(h.created).toHaveLength(0);
    });

    it('keeps the buddy inside that rectangle while he is dragged', () => {
      const area = fakeArea({ x: 0, y: 0, width: 1920, height: 1028 }, true);
      const h = harness({ caption: true, workArea: area });
      h.manager.show();
      h.manager.moveMascot(500, 5000); // far below the bottom of the screen
      const parsed = parseCaption(h.captionsFor('mascot').at(-1)!)!;
      expect(parsed.y).toBe(1028 - MASCOT_SIZE.height);
    });

    it('is skipped entirely when no source is supplied (every other platform)', () => {
      const h = harness();
      h.manager.show();
      // Electron's own number, synchronously, exactly as today.
      expect(h.created[0].y).toBe(1080 - MASCOT_SIZE.height - 24);
    });

    it('the real WorkAreaResolver fits the shape this manager asks for', () => {
      // Compile-time proof that the resolver matches what the manager expects.
      const resolver: BuddyWorkAreaSource = new WorkAreaResolver();
      expect(typeof resolver.refresh).toBe('function');
    });
  });
});

describe('a bad coordinate cannot park the buddy in the corner', () => {
  it('place() refuses a non-finite coordinate instead of writing 0,0', () => {
    // main.ts forwards the drag payload unvalidated and clampToWorkArea propagates NaN. Refuse it: 0 is a
    // screen corner, and place() writes this.pos, corrupting the buddy's position for good.
    const h = harness({ caption: true });
    h.manager.show();
    h.manager.moveMascot(700, 500);
    h.manager.moveMascot(Number.NaN, 500);
    h.manager.moveMascot(700, Number.POSITIVE_INFINITY);
    h.manager.moveMascot(Number.NaN, Number.NaN);
    const captions = h.captionsFor('mascot');
    expect(captions.length).toBeGreaterThan(0);
    // Every caption is legal and none is the substituted corner.
    for (const c of captions) expect(parseCaption(c), c).not.toBeNull();
    expect(captions.some((c) => /NaN|Infinity/.test(c))).toBe(false);
    expect(captions.filter((c) => c === 'YC:mascot@0,0')).toHaveLength(0);
  });

  it('the writer can never emit a caption either reader would refuse', () => {
    // Both caption readers reject more than six digits, and a rejected caption freezes the buddy silently, so
    // the writer clamps.
    const extremes = [0, -1, 999999, -999999, 1000000, -1000000, 1234567, 1e21, -1e21, 0.4, -0.6];
    for (const role of ['mascot', 'chat', 'bar'] as const) {
      for (const x of extremes) {
        for (const y of extremes) {
          const caption = buildCaption(role, x, y);
          expect(parseCaption(caption), caption).not.toBeNull();
          // ...and the helper's own regex, copied from the shipped script.
          expect(/^YC:(mascot|chat|bar)@(-?[0-9]{1,6}),(-?[0-9]{1,6})$/.test(caption), caption).toBe(true);
        }
      }
    }
  });
});

describe('persistence on the platforms where the move event still fires', () => {
  it('saves a move the app did not initiate when the caption channel is off', () => {
    // KDE X11 Meta+drag moves these windows, and place() only knows what the app asked for: the 'move'
    // listener must still remember it.
    vi.useFakeTimers();
    try {
      const h = harness({ caption: false });
      h.manager.show();
      const win = h.wins.mascot;
      expect(win).toBeDefined();
      win!.moveTo(321, 654);
      win!.emit('move');
      vi.advanceTimersByTime(500);   // persistence is debounced
      expect(h.saved.mascot).toEqual({ x: 321, y: 654 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not register the move listener on the caption path, where it never fires', () => {
    const h = harness({ caption: true });
    h.manager.show();
    const registered = h.wins.mascot!.on.mock.calls.map((c) => c[0] as string);
    expect(registered).not.toContain('move');
  });
});

// ─── Dragging, in window-local coordinates ───────────────────────────────────

/** Dragging in window-local coordinates: on Wayland the page is told its window sits at 0,0 forever, so a
 *  screen-position drag undoes itself every frame and the buddy bounces between two points. */
describe('dragging in window-local coordinates', () => {
  /** A buddy window plus the desktop that moves it. `caption: true` is Wayland-with-helper (native placement
   *  silently does nothing; renaming moves it). `at` is the true position, which the renderer must not know. */
  function fakeWin(role: BuddyRole, x: number, y: number, caption: boolean) {
    const at = { x, y };
    return {
      at,
      setBounds: vi.fn((bounds: { x: number; y: number }) => { if (!caption) { at.x = bounds.x; at.y = bounds.y; } }),
      setTitle: vi.fn((t: string) => {
        if (!caption) return;
        const p = parseCaption(t);           // the helper, running inside KWin
        if (p) { at.x = p.x; at.y = p.y; }
      }),
      getBounds: vi.fn(() => ({ ...at, ...SIZE[role] })),
      getPosition: vi.fn(() => [at.x, at.y]),
      isDestroyed: () => false,
      isVisible: () => false,
      show: vi.fn(), showInactive: vi.fn(), hide: vi.fn(), focus: vi.fn(),
      moveTop: vi.fn(), destroy: vi.fn(), setIgnoreMouseEvents: vi.fn(), on: vi.fn(),
      webContents: { send: vi.fn(), on: vi.fn(), once: vi.fn(), id: 7 },
    };
  }

  function harness(caption: boolean, start: { x: number; y: number }) {
    const wins: Partial<Record<BuddyRole, ReturnType<typeof fakeWin>>> = {};
    const deps: BuddyWindowManagerDeps = {
      createBuddyWindow: (variant, o) => {
        const w = fakeWin(variant, o.x, o.y, caption);
        wins[variant] = w;
        return w as unknown as Electron.BrowserWindow;
      },
      getPersistedPosition: () => start,
      setPersistedPosition: vi.fn(),
      getPersistedDock: () => null,
      setPersistedDock: vi.fn(),
      registry: { subscribe: vi.fn(), unsubscribe: vi.fn() } as never,
      mainWindow: () => null,
      onStatusChanged: vi.fn(),
      captionChannelLive: caption ? () => true : undefined,
    };
    const manager = new BuddyWindowManager(deps);
    manager.show();
    return { manager, mascot: () => wins.mascot!.at };
  }

  /** One drag driven as the desktop does: each frame the window reports finger minus its own position, and
   *  the app gets how far that strayed from the grabbed pixel. */
  function drag(h: ReturnType<typeof harness>, grab: { x: number; y: number }, path: Array<{ x: number; y: number }>) {
    const seen: Array<{ x: number; y: number }> = [];
    for (const finger of path) {
      const here = h.mascot();
      h.manager.moveMascotFromPointer(finger.x - here.x - grab.x, finger.y - here.y - grab.y);
      seen.push({ ...h.mascot() });
    }
    return seen;
  }

  const START = { x: 400, y: 300 };
  const GRAB = { x: 40, y: 40 };
  // 20 frames of a slow, straight drag down and to the right.
  const PATH = Array.from({ length: 20 }, (_, i) => ({
    x: START.x + GRAB.x + i * 7,
    y: START.y + GRAB.y + i * 5,
  }));

  describe.each([
    ['Wayland, moved by the helper', true],
    ['Windows / macOS / X11, moved by the OS', false],
  ])('a drag on %s', (_label, caption) => {
    it('puts the buddy exactly under the finger on every single frame', () => {
      const h = harness(caption, START);
      const seen = drag(h, GRAB, PATH);
      expect(seen).toEqual(PATH.map((f) => ({ x: f.x - GRAB.x, y: f.y - GRAB.y })));
    });

    it('never moves backwards while the finger moves forwards', () => {
      // The flicker, stated as a property. A window that bounces between two
      // points fails this on frame 2, whatever the endpoints happen to be.
      const h = harness(caption, START);
      const seen = drag(h, GRAB, PATH);
      for (let i = 1; i < seen.length; i++) {
        expect(seen[i].x).toBeGreaterThan(seen[i - 1].x);
        expect(seen[i].y).toBeGreaterThan(seen[i - 1].y);
      }
    });

    it('holds still when the finger holds still', () => {
      const h = harness(caption, START);
      const still = Array.from({ length: 8 }, () => ({ x: START.x + GRAB.x, y: START.y + GRAB.y }));
      const seen = drag(h, GRAB, still);
      expect(new Set(seen.map((p) => `${p.x},${p.y}`)).size).toBe(1);
    });
  });

  describe('moveMascotFromPointer', () => {
    it('refuses a cursor offset that is not a number, and does not move him', () => {
      // main.ts forwards the renderer's payload unvalidated, and a NaN here would
      // be added to a real position and park him in the corner permanently.
      const h = harness(true, START);
      h.manager.moveMascotFromPointer(Number.NaN, 10);
      h.manager.moveMascotFromPointer(10, Number.POSITIVE_INFINITY);
      expect(h.mascot()).toEqual(START);
    });
  });
});

// ─── clampToWorkArea ──────────────────────────────────────────────────────────

describe('clampToWorkArea', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1080 };

  it('returns input position when fully inside', () => {
    expect(clampToWorkArea({ x: 100, y: 100 }, { width: 80, height: 80 }, wa))
      .toEqual({ x: 100, y: 100 });
  });

  it('clamps right edge when x + width > workArea right', () => {
    expect(clampToWorkArea({ x: 1900, y: 100 }, { width: 80, height: 80 }, wa))
      .toEqual({ x: 1840, y: 100 });
  });

  it('clamps bottom edge when y + height > workArea bottom', () => {
    expect(clampToWorkArea({ x: 100, y: 1060 }, { width: 80, height: 80 }, wa))
      .toEqual({ x: 100, y: 1000 });
  });

  it('clamps negative x/y to work area origin', () => {
    expect(clampToWorkArea({ x: -50, y: -50 }, { width: 80, height: 80 }, wa))
      .toEqual({ x: 0, y: 0 });
  });

  it('handles non-zero workArea origin (secondary monitor)', () => {
    const wa2 = { x: 1920, y: 0, width: 1920, height: 1080 };
    expect(clampToWorkArea({ x: 1900, y: 100 }, { width: 80, height: 80 }, wa2))
      .toEqual({ x: 1920, y: 100 });
  });
});

// ─── Where the buddy's position comes from ────────────────────────────────────

/** Where the buddy's position and screen area come from. On Wayland a window reports the position it was
 *  born at forever (so the app remembers it: rectOf()), and Electron reports the whole screen, taskbar
 *  included. Source checks, to catch a new read on a path no test drives. */

describe('where the buddy’s position comes from', () => {
  const MANAGER = 'src/main/buddy-window-manager.ts';

  function read(rel: string): string[] {
    // Split on \r?\n: with CRLF checkouts exact line comparisons would never match.
    return readFileSync(join(__dirname, '..', rel), 'utf8').split(/\r?\n/);
  }

  function isComment(line: string): boolean {
    const t = line.trimStart();
    return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
  }

  const lines = read(MANAGER);

  it('nothing asks a buddy window where it is, except rectOf', () => {
    const hits = lines
      .map((l, i) => ({ line: l, n: i + 1 }))
      .filter(({ line }) => /\.(getBounds|getPosition)\(/.test(line) && !isComment(line));

    // The two inside rectOf: one for a window that isn't one of ours, one for
    // the ordinary desktops where the window tells the truth.
    const rectOfStart = lines.findIndex((l) => l.includes('private rectOf(win: BrowserWindow)'));
    const rectOfEnd = lines.findIndex((l, i) => i > rectOfStart && l === '  }');
    expect(rectOfStart).toBeGreaterThan(-1);
    expect(rectOfEnd).toBeGreaterThan(rectOfStart);

    // ONE marked exception: the 'move' listener reads real bounds, only off the caption path, where they are
    // true (it keeps a KDE X11 Meta+drag remembered).
    const sanctioned = hits.filter(({ line }) => line.includes('sanctioned-real-bounds'));
    expect(sanctioned, 'the sanctioned-real-bounds marker should appear exactly once').toHaveLength(1);

    const strays = hits.filter(
      ({ n, line }) =>
        (n <= rectOfStart || n > rectOfEnd) && !line.includes('sanctioned-real-bounds'),
    );
    expect(
      strays.map((h) => `${MANAGER}:${h.n}  ${h.line.trim()}`),
      'a buddy window may only be asked for its position inside rectOf()',
    ).toEqual([]);
    // ...and rectOf really is the thing doing the asking, so the scope above
    // cannot silently become empty and pass by accident.
    expect(hits.length).toBeGreaterThan(0);
  });

  it('nothing reads Electron’s idea of the usable screen area, except the one marked line', () => {
    const hits = lines
      .map((l, i) => ({ line: l, n: i + 1 }))
      .filter(({ line }) => /\.workArea\b/.test(line) && !isComment(line))
      // `this.deps.workArea` is the name of the injected source itself, not a
      // read of Electron's number.
      .filter(({ line }) => !/deps\.workArea/.test(line));

    // Exactly one raw read is allowed: the fallback for every platform that has
    // no work-area source, which is every platform except Wayland Linux. It
    // carries the marker so it is a deliberate exception, not an oversight.
    expect(hits.map((h) => h.line.trim())).toEqual([
      'if (!source) return display.workArea; // sanctioned-raw-work-area',
    ]);
  });
  // buddy-window-manager.ts is the only file that positions a buddy, so this scan is the whole story.
});

// ─── Taskbar-icon style ──────────────────────────────────────────────────────

// Taskbar-icon style: the same chat and button row, no mascot window.
describe('taskbar-icon style', () => {
  it('shows an icon and no mascot, and the icon opens the chat by it', () => {
    const tray = trayFake({ x: 1800, y: 1050, width: 24, height: 24 });
    const h = harness({ tray });
    h.manager.show('tray');
    expect(h.wins.mascot).toBeUndefined();
    expect(h.manager.getStatus()).toMatchObject({ visible: true, style: 'tray' });
    tray.handlers!.onToggleChat();
    const chat = h.created.find((c) => c.variant === 'chat')!;
    // Centred on the icon (clamped on-screen), sitting against the bottom bar.
    expect(chat.x).toBe(1920 - CHAT_SIZE.width);
    expect(chat.y + CHAT_SIZE.height + BAR_SIZE.height).toBeLessThanOrEqual(1080);
    expect(chat.y + CHAT_SIZE.height + BAR_SIZE.height).toBeGreaterThan(1080 - 20);
  });

  it('tells the bar it hangs under the chat, so it draws its row at the top with the hints below', () => {
    // WHY: drawn at the bottom of its window (the floating style) the row sat a whole hint-room (34px) under the chat.
    const tray = trayFake({ x: 1800, y: 1050, width: 24, height: 24 });
    const h = harness({ tray });
    h.manager.show('tray');
    tray.handlers!.onToggleChat();
    const states = (h.wins.bar?.webContents.send.mock.calls ?? []).filter((c) => c[0] === 'buddy:bar-state').map((c) => c[1]);
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((s) => s.under === true)).toBe(true);
  });

  it('puts a red dot on the icon while something needs you', () => {
    const tray = trayFake();
    const h = harness({ tray });
    h.manager.show('tray');
    h.manager.setAttentionNeeded(true);
    h.manager.setAttentionNeeded(false);
    expect(tray.attention).toEqual([false, true, false]);
  });

  it('switching style swaps the icon for the mascot — never both', () => {
    const tray = trayFake();
    const h = harness({ tray });
    h.manager.show('tray');
    tray.handlers!.onSwitchToFloating();
    expect(tray.destroyed).toBe(1);
    expect(h.wins.mascot).toBeDefined();
    expect(h.manager.getStatus()).toMatchObject({ visible: true, style: 'floating' });
  });

  it('Bigger chat and Smaller chat keep the button row against the chat', () => {
    vi.useFakeTimers();
    try {
      // An icon at the TOP of the screen (a menu bar): the chat grows downward, away from the old row.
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
    } finally {
      vi.useRealTimers();
    }
  });

  it('a screen that changes shape moves the chat and its row back to the icon', () => {
    const tray = trayFake({ x: 1800, y: 1050, width: 24, height: 24 });
    const h = harness({ tray });
    h.manager.show('tray');
    tray.handlers!.onToggleChat();
    const home = { chat: { ...h.wins.chat!.at }, bar: { ...h.wins.bar!.at } };
    // The desktop shoved the windows about on its own.
    h.wins.chat!.moveTo(10, 10);
    h.wins.bar!.moveTo(700, 20);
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

describe("the chat's two sizes (the bar's size button)", () => {
  const sentTo = (w: FakeWin | undefined, channel: string) =>
    (w?.webContents.send.mock.calls ?? []).filter((c) => c[0] === channel).map((c) => c[1]);

  it('switches an open chat to the large size and back, remembers it, and tells the chat and the bar', () => {
    vi.useFakeTimers();
    const h = harness();
    try {
      h.manager.show();
      h.manager.toggleChat();
      h.manager.toggleChat(); // close, so the bar exists and is re-created on the next open
      vi.advanceTimersByTime(200);
      h.manager.toggleChat();
      expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
      h.manager.toggleChatSize();
      // First the panel fades out, and the window has not changed yet...
      expect(sentTo(h.wins.chat, 'buddy:chat-state').at(-1)).toEqual({ visible: true, resize: 'out' });
      expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
      // ...then, while it is invisible, the window changes and the panel is told to grow back in.
      vi.advanceTimersByTime(100);
      expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE_LARGE);
      expect(sentTo(h.wins.chat, 'buddy:chat-state').at(-1)).toMatchObject({ visible: true, resize: 'in' });
      expect(h.saved.chatSize).toBe('large');
      expect(sentTo(h.wins.chat, 'buddy:chat-size').at(-1)).toBe('large');
      expect(sentTo(h.wins.bar, 'buddy:chat-size').at(-1)).toBe('large');
      h.manager.toggleChatSize();
      vi.advanceTimersByTime(100);
      expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE);
      expect(h.saved.chatSize).toBe('small');
      // The way back to small also lowers the window's size limits — without it Linux refused to shrink it.
      expect(h.wins.chat!.setMinimumSize).toHaveBeenLastCalledWith(CHAT_SIZE.width, CHAT_SIZE.height);
      expect(h.wins.chat!.setMaximumSize).toHaveBeenLastCalledWith(CHAT_SIZE.width, CHAT_SIZE.height);
    } finally {
      h.manager.hide();
      vi.useRealTimers();
    }
  });

  it('opens at the remembered large size', () => {
    const h = harness({ chatSize: 'large' });
    try {
      h.manager.show();
      h.manager.toggleChat();
      expect(h.wins.chat!.getBounds()).toMatchObject(CHAT_SIZE_LARGE);
    } finally {
      h.manager.hide();
    }
  });

  it('on the rename channel the chat resizes itself, since it cannot be moved by the app', () => {
    vi.useFakeTimers();
    const h = harness({ caption: true });
    try {
      h.manager.show();
      h.manager.toggleChat();
      h.manager.toggleChatSize();
      vi.advanceTimersByTime(100);
      expect(h.wins.chat!.setSize).toHaveBeenLastCalledWith(CHAT_SIZE_LARGE.width, CHAT_SIZE_LARGE.height);
    } finally {
      h.manager.hide();
      vi.useRealTimers();
    }
  });

  it("tells the chat which side of it the buddy is on, so it grows out of him", () => {
    vi.useFakeTimers();
    const h = harness();
    try {
      h.manager.show();
      h.manager.toggleChat();
      h.manager.toggleChat();
      vi.advanceTimersByTime(200);
      h.manager.toggleChat();
      const cue = sentTo(h.wins.chat, 'buddy:chat-state').at(-1) as { visible: boolean; mascot: string };
      expect(cue.visible).toBe(true);
      expect(['above', 'below']).toContain(cue.mascot);
    } finally {
      h.manager.hide();
      vi.useRealTimers();
    }
  });
});

describe('the session the buddy chat is showing', () => {
  it('is the viewed session only while the chat is open, and each open or switch is announced', () => {
    vi.useFakeTimers();
    try {
      const announced = vi.fn();
      const h = harness({ onWatchedSessionChanged: announced });
      h.manager.show();
      h.manager.setViewedSession('s1');
      // Chosen but not on screen: a reply finishing now has not been seen.
      expect(h.manager.watchedSession()).toBeNull();
      h.manager.toggleChat();
      expect(h.manager.watchedSession()).toBe('s1');
      announced.mockClear();
      h.manager.setViewedSession('s2');
      expect(h.manager.watchedSession()).toBe('s2');
      expect(announced).toHaveBeenCalledTimes(1);
      h.manager.toggleChat(); // close
      expect(h.manager.watchedSession()).toBeNull();
      announced.mockClear();
      h.manager.toggleChat(); // re-open: the owner window hears again
      vi.advanceTimersByTime(300);
      expect(h.manager.watchedSession()).toBe('s2');
      expect(announced).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the screen turning', () => {
  // Turning a laptop-tablet to portrait: the desktop pushes each window back on
  // screen by itself, and the app is never told where. The buddy must lay all
  // three pieces out again from the mascot, as one group.
  const rect = { x: 0, y: 0, width: 1920, height: 1080 };
  const area: BuddyWorkAreaSource = {
    ready: true,
    refresh: () => Promise.resolve(),
    areaFor: () => ({ rect: { ...rect }, resolved: true }),
  };
  // Where a window was last sent: its latest title, or the one it was born with.
  const last = (h: Harness, role: BuddyRole) => {
    const t = h.captionsFor(role).at(-1) ?? h.created.filter((c) => c.variant === role).at(-1)!.title!;
    return parseCaption(t)!;
  };
  const turn = () => Object.assign(rect, { width: 1080, height: 1920 });

  beforeEach(() => { Object.assign(rect, { width: 1920, height: 1080 }); });

  it('lays the mascot, chat and strip out together on the new screen', () => {
    vi.useFakeTimers();
    try {
      const h = harness({ caption: true, workArea: area, savedPos: { x: 1700, y: 900 } });
      h.manager.show();
      h.manager.toggleChat();
      vi.advanceTimersByTime(300);
      turn();
      h.manager.screenChanged();
      const m = last(h, 'mascot'), c = last(h, 'chat'), b = last(h, 'bar');
      // All on the narrower screen…
      expect(m.x + MASCOT_SIZE.width).toBeLessThanOrEqual(1080);
      expect(c.x + CHAT_SIZE.width).toBeLessThanOrEqual(1080);
      expect(b.x + BAR_SIZE.width).toBeLessThanOrEqual(1080);
      // …and exactly where closing and reopening the chat there would put them.
      h.manager.toggleChat();
      vi.advanceTimersByTime(300);
      h.manager.toggleChat();
      vi.advanceTimersByTime(300);
      expect([last(h, 'mascot'), last(h, 'chat'), last(h, 'bar')]).toEqual([m, c, b]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves every window even when its spot is unchanged, because the desktop already moved it', () => {
    vi.useFakeTimers();
    try {
      const h = harness({ caption: true, workArea: area, savedPos: { x: 200, y: 200 } });
      h.manager.show();
      vi.advanceTimersByTime(300);
      const at = last(h, 'mascot');
      turn();
      h.manager.screenChanged();
      // A title the helper has not seen, then the real one: two changes, so it moves.
      const caps = h.captionsFor('mascot');
      expect(caps.at(-2)).toBe(buildCaption('mascot', at.x, at.y + 1));
      expect(caps.at(-1)).toBe(buildCaption('mascot', at.x, at.y));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when the screen did not really change', () => {
    // KDE fires the change event three times whenever any window appears.
    const h = harness({ caption: true, workArea: area, savedPos: { x: 200, y: 200 } });
    h.manager.show();
    const n = h.titleCalls();
    h.manager.screenChanged();
    expect(h.titleCalls()).toBe(n);
  });
});

describe('a buddy window that crashes', () => {
  // hide() alone left Settings saying the buddy was on, with no buddy and no way to bring him back.
  it.each(['mascot', 'chat', 'bar'] as const)('%s crash reads as "hidden until restart", which offers Show now', (role) => {
    const h = harness();
    h.manager.show();
    h.manager.toggleChat();
    const [, gone] = h.wins[role]!.webContents.on.mock.calls.find((c: unknown[]) => c[0] === 'render-process-gone')!;
    gone({}, { reason: 'crashed' });
    expect(h.manager.getStatus()).toMatchObject({ visible: false, dismissed: true });
  });
});
