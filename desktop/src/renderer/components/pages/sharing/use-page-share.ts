// What a page's Sharing row says, read from the real share record (pages sharing task 17, slice 2).
//
// WHY a hook with a small shared "changed" signal: Page settings reads the share state, and the Share flow (a popup over it)
// CHANGES it (a publish writes the record). Without a signal, the row would keep saying "Not shared" until the window was
// reopened. After any publish the flow calls `pageShareChanged(pageId)` and every open reader asks again.
import { openTab } from '../../../utils/open-tab';
import { useCallback, useEffect, useState } from 'react';
import type { PageShareBridge, ShareStateAnswer } from '../../../../shared/page-share-types';

export function pageShareBridge(): PageShareBridge | undefined {
  return (window as unknown as { claude?: { pageShare?: PageShareBridge } }).claude?.pageShare;
}

export type ShareView =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'none'; notYours?: true }
  | { kind: 'link' | 'public'; url: string; version: number; installs: number | null; unpublished: boolean };

const listeners = new Set<(pageId: string) => void>();
/** Tell every open Sharing row that this page's share record changed (call after a publish). */
export function pageShareChanged(pageId: string): void { listeners.forEach((l) => l(pageId)); }

/** Run `again` whenever `pageShareChanged` names this page. */
export function usePageShareSignal(pageId: string | null, again: () => void): void {
  useEffect(() => {
    const on = (id: string) => { if (id === pageId) again(); };
    listeners.add(on);
    return () => { listeners.delete(on); };
  }, [pageId, again]);
}

function toView(a: ShareStateAnswer): ShareView {
  if (!a.ok) return { kind: 'failed', message: a.message };
  if (a.mode === 'none') return a.notYours ? { kind: 'none', notYours: true } : { kind: 'none' };
  return { kind: a.mode, url: a.url, version: a.version, installs: a.installs, unpublished: a.unpublished };
}

// WHY `null` is allowed (review 3, finding 12): Page settings mounts this hook while its dialog is closed (no page yet). It used to ask main about a page
// named "" every time Pages or an open page mounted; main answered NO_PAGE. With no page there is nothing to ask.
export function usePageShare(pageId: string | null): { view: ShareView; retry: () => void } {
  // WHY the answer carries its page: Page settings keeps this hook across pages, and the last page's link
  // (with its Copy button) stood there until the next answer arrived.
  const [answer, setAnswer] = useState<{ pageId: string | null; view: ShareView } | null>(null);
  const view: ShareView = answer && answer.pageId === pageId ? answer.view : { kind: 'loading' };
  const [tick, setTick] = useState(0);
  const retry = useCallback(() => { setAnswer(null); setTick((t) => t + 1); }, []);
  useEffect(() => {
    if (pageId === null) return;
    let live = true;
    const setView = (v: ShareView) => setAnswer({ pageId, view: v });
    const b = pageShareBridge();
    if (!b) { setView({ kind: 'failed', message: 'Sharing is not available here.' }); return; }
    // WHY the catch: a channel that throws (the computer went away) must end in the failure notice, never a row stuck on "loading".
    b.state(pageId).then((a) => { if (live) setView(toView(a)); }).catch(() => { if (live) setView({ kind: 'failed', message: 'Could not read this page’s sharing.' }); });
    return () => { live = false; };
  }, [pageId, tick]);
  const again = useCallback(() => setTick((t) => t + 1), []);
  usePageShareSignal(pageId, again);
  return { view, retry };
}

/** A link as the drawings write it: no "https://". */
export const plainLink = (url: string): string => url.replace(/^https?:\/\//, '');

/** "128 installs", or null when the marketplace's count is not known (the app never invents a number). */
export function installsWords(n: number | null): string | null {
  return n === null ? null : `${n} install${n === 1 ? '' : 's'}`;
}

/** Open an address in the computer's own browser (or a new tab on a phone). */
export function openAddress(url: string): void {
  const sh = (window as unknown as { claude?: { shell?: { openExternal?: (u: string) => unknown } } }).claude?.shell;
  if (sh?.openExternal) void sh.openExternal(url); else openTab(url);
}

type SaveResult = { ok: true; fileName: string } | { ok: false; cancelled?: boolean; message: string };

/** "Save as a file": prepare a copy, then save it. The computer's own window asks where (its Save window); a phone's browser gets
 *  the bytes and downloads them. WHY discard in the end: a prepared copy is held in main until it is used or thrown away. */
export async function saveAsFile(pageId: string, includeEntries = false): Promise<SaveResult> {
  const b = pageShareBridge();
  if (!b) return { ok: false, message: 'Sharing is not available here.' };
  try {
    const p = await b.prepare(pageId);
    if (!p.ok) return { ok: false, message: p.message };
    try {
      const s = await b.saveFile(p.prepId, includeEntries);
      if (s.ok) return { ok: true, fileName: s.fileName };
      if (s.code === 'CANCELLED') return { ok: false, cancelled: true, message: s.message };
      if (s.code !== 'USE_PACKAGE_BYTES') return { ok: false, message: s.message };
      const bytes = await b.packageBytes(p.prepId);
      if (!bytes.ok) return { ok: false, message: bytes.message };
      const bin = atob(bytes.base64); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([arr]));
      const a = document.createElement('a'); a.href = url; a.download = bytes.fileName; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      return { ok: true, fileName: bytes.fileName };
    } finally { void b.discard(p.prepId); }
  } catch {
    return { ok: false, message: 'Could not save the file. Try again.' };
  }
}
