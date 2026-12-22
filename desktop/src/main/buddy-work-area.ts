import type { Display } from 'electron';
import { kdeCall, readKdeSession, type KdeCallResult, type KdeScreen, type KdeSession } from './kde-dbus';
import type { Rect } from '../shared/buddy-geometry';

/**
 * Where the buddy is allowed to live on each screen.
 *
 * On native Wayland, Electron's `display.workArea` is the WHOLE screen (no protocol
 * tells an app about panel struts), so the mascot would sit on the taskbar. The real
 * rectangle has to be asked for over DBus.
 */
export type ResolvedArea = {
  rect: Rect;
  /**
   * True only when this came from plasmashell AND passed the containment check. Needed because
   * the fallback can look identical to a real answer (a screen with no panel).
   */
  resolved: boolean;
};

// plasmashell keeps the struts, not KWin: a KWin-only session has no such service.
const PLASMA_SERVICE = 'org.kde.plasmashell';
const STRUT_PATH = '/StrutManager';
const STRUT_METHOD = 'org.kde.PlasmaShell.StrutManager.availableScreenRect';

// `qdbus6 --literal …` → "[Argument: (iiii) 0, 0, 1707, 1015]". --literal is mandatory: without
// it qdbus6 complains ON STDOUT and EXITS 0 (see qdbusStdoutFailure in kde-dbus.ts).
const LITERAL_RECT = /^\[Argument: \(iiii\) (-?\d+), (-?\d+), (\d+), (\d+)\]/;

// Electron and KWin report slightly different fractional scales, so rounded bounds may differ
// by a pixel (untested on a second screen): match with slack.
const MATCH_TOLERANCE_PX = 2;

// Retries for a resolve that has never succeeded: plasmashell has no DBus activation file, so its
// name can be unclaimed for seconds after a restart, or claimed at login before panels exist.
const RETRY_BACKOFF_MS = [150, 450];

/** Parses the `--literal` reply. Anything else — including qdbus's own
 *  "I don't know how to display an argument of type '(iiii)'" complaint, which
 *  arrives on stdout at exit 0 — is null, NEVER a zero rect. */
export function parseAvailableScreenRect(stdout: string): Rect | null {
  const m = LITERAL_RECT.exec(stdout.trim());
  if (!m) return null;
  const rect = {
    x: Number(m[1]),
    y: Number(m[2]),
    width: Number(m[3]),
    height: Number(m[4]),
  };
  // A zero-area work area is not an answer, it is a malformed one. Accepting it
  // would clamp the buddy to a single point.
  if (rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

/** True when `inner` lies wholly inside `outer`. Exact, no slack — see
 *  WorkAreaResolver.areaFor for why this one is strict. */
export function containedIn(inner: Rect, outer: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function within(a: number, b: number, tolerance: number): boolean {
  return Math.abs(a - b) <= tolerance;
}

/**
 * Which KDE screen(s) each Electron display is. Matched by BOUNDS, because the
 * screen NAME is the one thing Electron does not expose (`display.label` is
 * "Built-in Screen", not "eDP-1") and the name is exactly what the DBus call
 * needs.
 *
 * A display with no candidate is absent from the map (it falls back). More than
 * one candidate means ambiguous — Plasma mirrors outputs by placing them at the
 * same position and size, which is what a projector in presentation mode is —
 * and the caller intersects their rectangles rather than picking one.
 */
export function matchScreens(
  displays: ReadonlyArray<{ id: number; bounds: Rect }>,
  kde: ReadonlyArray<KdeScreen>,
): Map<number, KdeScreen[]> {
  // KWin lists disabled screens too; their stale geometry could shadow the real primary.
  const live = kde.filter((s) => s.enabled);
  const out = new Map<number, KdeScreen[]>();
  for (const display of displays) {
    const hits = live.filter(
      (s) =>
        within(s.bounds.x, display.bounds.x, MATCH_TOLERANCE_PX) &&
        within(s.bounds.y, display.bounds.y, MATCH_TOLERANCE_PX) &&
        within(s.bounds.width, display.bounds.width, MATCH_TOLERANCE_PX) &&
        within(s.bounds.height, display.bounds.height, MATCH_TOLERANCE_PX),
    );
    if (hits.length > 0) out.set(display.id, hits);
  }
  return out;
}

/** Overlap of two rectangles, or null when they do not overlap. */
function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/** Everything the resolver touches outside itself, injectable so the whole
 *  lifecycle is unit-testable without a compositor. */
export interface WorkAreaDeps {
  listDisplays(): Promise<ReadonlyArray<{ id: number; bounds: Rect }>>;
  readSession(): Promise<KdeSession | null>;
  callScreenRect(name: string): Promise<KdeCallResult>;
  wait(ms: number): Promise<void>;
}

function defaultDeps(): WorkAreaDeps {
  return {
    // Imported lazily: this module is also loaded by unit tests, which have no
    // Electron to hand and never take this path.
    listDisplays: async () => {
      const { screen } = await import('electron');
      return screen.getAllDisplays().map((d) => ({ id: d.id, bounds: d.bounds }));
    },
    readSession: () => readKdeSession(),
    callScreenRect: (name) =>
      kdeCall(['--literal', PLASMA_SERVICE, STRUT_PATH, STRUT_METHOD, name]),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** Reasons meaning "plasmashell is not on the bus" (only used to stop retrying).
 *  qdbus6 says "does not exist"; the other phrases are dbus-send / older qdbus wording. */
function looksLikeServiceMissing(reason: string): boolean {
  const r = reason.toLowerCase();
  return (
    r.includes('does not exist') ||
    r.includes('serviceunknown') ||
    r.includes('was not provided by any .service files') ||
    r.includes('no such service') ||
    r.includes('service is not registered')
  );
}

export class WorkAreaResolver {
  private readonly deps: WorkAreaDeps;
  /** display id → the last rectangle that came back resolved AND contained. */
  private readonly areas = new Map<number, Rect>();
  private settled = false;
  private everResolved = false;
  private serviceAbsent = false;
  private inFlight: Promise<void> | null = null;
  private dirty = false;
  /** Last parsed KDE screen inventory; see resolveOnce for why it is cached. */
  private lastSession: KdeSession | null = null;

  constructor(deps: Partial<WorkAreaDeps> = {}) {
    this.deps = { ...defaultDeps(), ...deps };
  }

  /** True once a refresh has finished, NOT "we got a real answer" (see ResolvedArea.resolved). */
  get ready(): boolean {
    return this.settled;
  }

  /**
   * Await once before any buddy window exists: the mascot is placed synchronously at creation and
   * the app gets no readback of a compositor-side move, so a wrong first placement stays.
   */
  refresh(): Promise<void> {
    // Coalesce bursts of display events. The dirty flag adds one trailing re-run, so a
    // monitor plugged in mid-pass is not answered from the old inventory.
    if (this.inFlight) {
      this.dirty = true;
      return this.inFlight;
    }
    this.inFlight = this.runUntilClean().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runUntilClean(): Promise<void> {
    this.dirty = false;
    await this.run();
    if (this.dirty) {
      this.dirty = false;
      await this.run();
    }
  }

  private async run(): Promise<void> {
    // Retry only while we have never had an answer and plasmashell may exist;
    // otherwise every drag start would pay the backoff.
    const maxRetries = this.everResolved || this.serviceAbsent ? 0 : RETRY_BACKOFF_MS.length;
    let missingOnly = true;
    // `settled` gates creating the first buddy, and a dep can throw (getAllDisplays before
    // app-ready), so it is set in `finally`: the fallback IS an answer.
    try {
      for (let attempt = 0; ; attempt++) {
        const outcome = await this.resolveOnce();
        // Only failures that reached a DBus call can vote on "no plasmashell";
        // a display KDE reports nothing for is a match failure.
        missingOnly = outcome.calledAndFailed > 0 && outcome.failedWithServiceMissing === outcome.calledAndFailed;
        if (outcome.resolved > 0 || attempt >= maxRetries) break;
        await this.deps.wait(RETRY_BACKOFF_MS[attempt]);
      }
      if (!this.everResolved && missingOnly) this.serviceAbsent = true;
    } catch {
      // Swallowed: areaFor already reports resolved:false. Rethrowing would mean no buddy at all.
    } finally {
      this.settled = true;
    }
  }

  private async resolveOnce(): Promise<{
    resolved: number;
    failed: number;
    /** Failures that actually reached a DBus call — the only ones entitled to
     *  vote on "this session has no plasmashell" (see run()). */
    calledAndFailed: number;
    failedWithServiceMissing: number;
  }> {
    let resolved = 0;
    let failed = 0;
    let calledAndFailed = 0;
    let failedWithServiceMissing = 0;

    const displays = await this.deps.listDisplays();

    // Reading the screen inventory is a subprocess, so reuse it while it still explains every
    // display (a hotplug breaks the match and forces a re-read). Panel changes fire no event.
    let session = this.lastSession;
    let matches = session ? matchScreens(displays, session.screens) : null;
    const explainsAll =
      matches !== null && displays.every((d) => (matches?.get(d.id)?.length ?? 0) > 0);
    if (!explainsAll) {
      session = await this.deps.readSession();
      matches = session ? matchScreens(displays, session.screens) : null;
      this.lastSession = session;
    }
    // KWin itself is unreachable, so no strut call was even attempted.
    if (!session || !matches) return { resolved, failed: 1, calledAndFailed: 0, failedWithServiceMissing: 0 };

    for (const display of displays) {
      const candidates = matches.get(display.id);
      if (!candidates || candidates.length === 0) {
        // No match: keep what we had (areaFor re-checks it). No DBus call happened,
        // so this is not a call failure.
        failed++;
        continue;
      }

      const rects: Rect[] = [];
      let callFailed = false;
      for (const candidate of candidates) {
        const call = await this.deps.callScreenRect(candidate.name);
        if (!call.ok) {
          callFailed = true;
          calledAndFailed++;
          if (looksLikeServiceMissing(call.reason)) failedWithServiceMissing++;
          break;
        }
        const rect = parseAvailableScreenRect(call.stdout);
        if (!rect) {
          // An unparseable reply is a failure, never a zero rect.
          callFailed = true;
          break;
        }
        rects.push(rect);
      }
      if (callFailed || rects.length === 0) {
        failed++;
        continue;
      }

      // Mirrored outputs: use the INTERSECTION so the mascot cannot land on either one's
      // panel. Every candidate must answer, or the result could be too large.
      let rect: Rect | null = rects[0];
      for (const other of rects.slice(1)) {
        rect = rect ? intersect(rect, other) : null;
      }

      // THE CONTAINMENT CHECK: the rect is in GLOBAL coordinates. A mis-matched screen would
      // pin the buddy to another monitor on every drag, so an uncontained rect is discarded.
      if (!rect || !containedIn(rect, display.bounds)) {
        failed++;
        continue;
      }

      this.areas.set(display.id, rect);
      resolved++;
    }

    if (resolved > 0) this.everResolved = true;
    return { resolved, failed, calledAndFailed, failedWithServiceMissing };
  }

  /**
   * A pure read of the last refresh, safe on every drag frame. The fallback is `workArea`, not
   * `bounds`: identical on KDE Wayland, and correct on platforms that report it.
   */
  areaFor(display: Display): ResolvedArea {
    const cached = this.areas.get(display.id);
    // Re-checked: a display can move or resize between refreshes.
    if (cached && containedIn(cached, display.bounds)) {
      return { rect: cached, resolved: true };
    }
    return { rect: display.workArea, resolved: false };
  }
}
