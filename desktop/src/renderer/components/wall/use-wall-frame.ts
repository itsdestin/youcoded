// use-wall-frame.ts — how a screen frames an untrusted document (a page, an HTML file's preview) from its own
// walled-off address instead of an in-page `srcdoc` (pages sharing task 19, design 4.2).
//
// WHY this is one hook for both screens: PageHost and HtmlView have the same need (hand main the finished document, get an
// address back, frame it, give the address back when the frame goes away), and the rules around that, above all "never
// fall back to srcdoc when the wall fails", belong in one place.
//
// WHICH hosts: only where `capabilities.wall` is true, today the computer's own window. A phone's browser and the Android
// app keep the frame they have always had (`mode: 'srcdoc'`), because their wall transport is task 20; this is the one
// function that flips when they get it. Where the wall IS available a failure is shown, never answered by quietly
// framing the document in the page: that would remove the very thing the wall is for.
import { useCallback, useEffect, useState } from 'react';
import { getCapabilities } from '../../platform';
import { isWorkbenchDocument } from '../../workbench-mode';
import type { WallKind, WallOpenAnswer } from '../../../shared/wall-types';

/** True when this screen's host serves the wall (and the bridge to ask for it exists). Read on every call, never cached. */
export function wallAvailable(): boolean {
  return getCapabilities().wall === true && typeof window !== 'undefined' && typeof window.claude?.wall?.open === 'function';
}

/** WHY (pages sharing task 20, the agreed fallback): a page that came from SOMEONE ELSE must never run in the in-page frame, which inherits
 *  the app's own policy. Where no wall is available (an Android app whose wall is not yet proven, a phone served by a dev server) such a
 *  page is not opened; the screen shows the standard notice instead. The person's own pages and file previews are untouched. The UI
 *  workbench is exempt: it is a picture-taking tool with fake pages, not a host. */
export function foreignPageNeedsWall(foreign: boolean | undefined): boolean {
  return foreign === true && !wallAvailable() && !isWorkbenchDocument();
}

export const WALL_FAILED_MESSAGE = "This page can't be opened safely on this device right now.";

/** The sharing design's words for a phone without the wall: the Android app never has it yet, so there is nothing to
 *  try again. */
export const OPENS_ON_COMPUTER_MESSAGE = 'This page came from someone else. For now it can only be opened on your computer.';

async function open(kind: WallKind, document: string): Promise<WallOpenAnswer> {
  try { return await window.claude.wall!.open(kind, document); }
  // WHY a fixed sentence: the transport's own error says nothing a person can act on, and an invented cause would be wrong.
  catch { return { ok: false, code: 'WALL_UNAVAILABLE', message: WALL_FAILED_MESSAGE }; }
}

function close(token: string): void {
  // WHY ignored: the document also closes with its window; a failed close leaves nothing a person could notice.
  try { void Promise.resolve(window.claude.wall?.close(token)).catch(() => { /* benign: closes with the window anyway */ }); } catch { /* same */ }
}

export type WallFrame =
  /** Not used on this host (or nothing to frame yet): frame the document as before, with `srcDoc`. */
  | { mode: 'srcdoc' }
  /** The wall is being asked for. Show the same "Opening" state the screen already has. */
  | { mode: 'opening' }
  | { mode: 'ready'; url: string }
  | { mode: 'failed'; message: string; retry: () => void };

type Settled = { doc: string; kind: WallKind; url: string; token: string } | { doc: string; kind: WallKind; message: string };

/** `doc` is the finished document, or null while there is nothing to frame (not loaded, waiting for an approval, hidden). */
export function useWallFrame(kind: WallKind, doc: string | null): WallFrame {
  const [settled, setSettled] = useState<Settled | null>(null);
  const [attempt, setAttempt] = useState(0);
  const wall = wallAvailable();

  useEffect(() => {
    if (!wall || doc === null) { setSettled(null); return; }
    let cancelled = false;
    let token: string | null = null;
    void open(kind, doc).then((r) => {
      if (cancelled) { if (r.ok) close(r.token); return; }   // the screen moved on while main was answering
      if (r.ok) { token = r.token; setSettled({ doc, kind, url: r.url, token: r.token }); }
      else setSettled({ doc, kind, message: r.message || WALL_FAILED_MESSAGE });
    });
    // WHY close on every change: the frame this address was for is gone (closed, another page, rebuilt after an edit), so the
    // document must not outlive it.
    // Forgotten too: the same document coming back before the next answer must not be framed at the closed address.
    return () => { cancelled = true; if (token) { close(token); setSettled(null); } };
  }, [wall, kind, doc, attempt]);

  const retry = useCallback(() => { setSettled(null); setAttempt((n) => n + 1); }, []);
  if (!wall || doc === null) return { mode: 'srcdoc' };
  // WHY compared by value: after a new document is chosen the old address is still in state for one render; it must not be framed.
  if (!settled || settled.doc !== doc || settled.kind !== kind) return { mode: 'opening' };
  return 'url' in settled ? { mode: 'ready', url: settled.url } : { mode: 'failed', message: settled.message, retry };
}
