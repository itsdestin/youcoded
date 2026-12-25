// Keeps editor frames on their own office:// origin: CSP cannot stop a script navigating its frame to a URL carrying
// document text, and will-navigate never sees subframes. Only frames that are or were Office frames (remembered by
// frameTreeNodeId, so about:blank or data: is no way out).

export interface GuardFrame {
  readonly url: string;
  readonly frameTreeNodeId: number;
  readonly parent: GuardFrame | null;
}

export interface FrameNavigation {
  url: string;
  isMainFrame: boolean;
  frame: GuardFrame | null;
  initiator?: GuardFrame | null;
}

const isOfficeUrl = (url: string): boolean => url.startsWith('office:');
// Never reach the network; the editor makes these for printing and dialogs.
const isLocalToOffice = (url: string): boolean =>
  url === 'about:blank' || url === 'about:srcdoc' || url.startsWith('blob:office:');

/** A destroyed frame throws on access. */
function safe<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

function insideOffice(frame: GuardFrame | null | undefined, known: Set<number>): boolean {
  for (let f = frame ?? null, hops = 0; f && hops < 32; f = safe(() => f!.parent, null), hops++) {
    const id = safe(() => f!.frameTreeNodeId, -1);
    if (known.has(id) || isOfficeUrl(safe(() => f!.url, ''))) return true;
  }
  return false;
}

/** Adds to known when a frame heads to office:. */
export function blocksOfficeFrameNavigation(nav: FrameNavigation, known: Set<number>): boolean {
  // will-navigate guards the top frame.
  if (nav.isMainFrame) return false;
  if (isOfficeUrl(nav.url)) {
    const id = safe(() => nav.frame?.frameTreeNodeId ?? -1, -1);
    if (id >= 0) known.add(id);
    return false;
  }
  const fromOffice = insideOffice(nav.frame, known) || insideOffice(nav.initiator, known);
  if (!fromOffice) return false;
  return !isLocalToOffice(nav.url);
}

export function sealOfficeFrames(contents: {
  on(event: 'will-frame-navigate', listener: (e: FrameNavigation & { preventDefault(): void }) => void): unknown;
}): void {
  const known = new Set<number>();
  contents.on('will-frame-navigate', (e) => {
    if (blocksOfficeFrameNavigation(e, known)) {
      e.preventDefault();
      console.warn(`[office] blocked an editor frame from leaving its document origin (${e.url.slice(0, 80)})`);
    }
  });
}
