// Add a page, wired to the real inspect and add channels (pages sharing task 17, slice 4).
//
// WHY this file: ShareDesignsR2.tsx holds the approved Add drawings (the popup of three rows, the one-box Import card, the
// "Add <name>" popup) as components that take their words as props; this file is the only place that knows where those words come
// from (`pageshare:inspect`, `pageshare:add`) and what happens when something goes wrong. Nothing is drawn here that the drawings did
// not show, except the app's shared loading, error and notice parts for the states no drawing covers.
import React, { useEffect, useState } from 'react';
import { Callout, ErrorState, LoadingState, Dialog } from '../../ui';
import { useArtifactDispatch } from '../../../state/ArtifactContext';
import { OPEN_MARKETPLACE_EVENT } from '../../../state/raise-notice';
import { useScreenOpen } from '../../../shoot-mode';
import { isAndroid } from '../../../platform';
import { foreignPageNeedsWall } from '../../wall/use-wall-frame';
import type { InspectAnswer, InspectRequestSource } from '../../../../shared/page-share-types';
import { AddConfirm, AddPaste, AddPopupD1 } from './ShareDesignsR2';
import { pageShareBridge } from './use-page-share';
import { refreshPages } from '../use-pages';
import { askForPagesTab } from '../../marketplace/MarketplacePages';

type Inspected = Extract<InspectAnswer, { ok: true }>;
type Step = 'menu' | 'paste' | 'confirm' | 'listing';

/** Codes where trying the same thing again can work (a connection or a busy service), as opposed to a link or file that is simply
 *  not a page. A "Try again" on the second kind would promise something that cannot happen. */
const RETRYABLE = new Set(['LINK_OFFLINE', 'RATE_LIMITED', 'REVISION_CHANGED', 'WRITE_FAILED', 'FAILED']);

/** main's own sentence, except for the two codes whose message is an internal note rather than something to read. */
function words(code: string, message: string): string {
  if (code === 'LINK_BAD') return 'That is not a link to a shared page.';
  if (code === 'BAD_REQUEST') return 'That could not be read as a link or a page file.';
  return message;
}

/** A failure notice: the shared error box with Try again when trying again can work; otherwise the same red box with just the cause
 *  (a link that is not a page has no "again"; the standards ask for no button that promises what cannot happen). */
function Failure({ error }: { error: { message: string; again?: () => void } }) {
  return error.again ? <ErrorState variant="inline" message={error.message} onRetry={error.again} /> : <Callout tone="danger">{error.message}</Callout>;
}

/** A file's bytes as base64, for a phone (it cannot hand main a file path). */
function toBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

/** Ask the person's device for a page file with its own file picker (a phone has no Open window on the computer). */
function pickFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const i = document.createElement('input');
    i.type = 'file';
    i.onchange = () => resolve(i.files?.[0] ?? null);
    i.oncancel = () => resolve(null);
    i.click();
  });
}

/** The three popups of Add a page. `onCreate` starts the app's own "create a page" (the first row); the second row opens the
 *  marketplace; the third is Import. */
/** `start`: open straight on a marketplace listing (the listing page's Install / Create your own) instead of the three-row menu.
 *  It looks the listing up, then shows the same "Add <name>" popup Import shows; `own` adds it as the person's own copy. */
export function AddFlow({ onClose, onCreate, onAdded, screens, start, layer }: { onAdded?: (name: string) => void; onClose: () => void; onCreate: () => void; screens: { menu: string; paste: string; confirm: string }; start?: { listingId: string; own?: boolean }; layer?: 2 | 3 }) {
  const dispatch = useArtifactDispatch();
  const b = pageShareBridge();
  const [step, setStep] = useState<Step>(start ? 'listing' : 'menu');
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState<'inspect' | 'add' | null>(null);
  const [error, setError] = useState<{ message: string; again?: () => void } | null>(null);
  const [insp, setInsp] = useState<Inspected | null>(null);

  const fail = (code: string, message: string, again: () => void) => setError({ message: words(code, message), ...(RETRYABLE.has(code) ? { again } : {}) });

  const inspect = async (source: InspectRequestSource) => {
    if (!b) { setError({ message: 'Adding a page is not available here.' }); return; }
    setBusy('inspect'); setError(null);
    try {
      const r = await b.inspect(source);
      if (!r.ok) { fail(r.code, r.message, () => { void inspect(source); }); return; }
      setInsp(r); setStep('confirm');
    } catch {
      setError({ message: 'Could not look at that page. Try again.', again: () => { void inspect(source); } });
    } finally { setBusy(null); }
  };

  // WHY upload for a phone and for a dropped file: neither can hand main a path (a request never carries one), so the bytes go
  // through `upload`, which gives back the same kind of one-time token the computer's own Open window does.
  const fromBytes = async (f: File) => {
    if (!b) { setError({ message: 'Adding a page is not available here.' }); return; }
    setBusy('inspect'); setError(null);
    try {
      const u = await b.upload(await toBase64(f));
      if (!u.ok) { fail(u.code, u.message, () => { void fromBytes(f); }); setBusy(null); return; }
      setBusy(null);
      await inspect({ fileToken: u.fileToken });
    } catch {
      setError({ message: 'Could not read that file. Try again.' }); setBusy(null);
    }
  };

  const openFile = async () => {
    if (!b) { setError({ message: 'Adding a page is not available here.' }); return; }
    setError(null);
    const c = await b.chooseFile().catch(() => null); // benign: a null answer is reported just below as "could not open the file window"
    if (!c) { setError({ message: 'Could not open the file window. Try again.', again: () => { void openFile(); } }); return; }
    if (c.ok) { await inspect({ fileToken: c.fileToken }); return; }
    // Closing the file window is the person's own answer, not a failure.
    if (c.code === 'CANCELLED') return;
    if (c.code === 'USE_UPLOAD') { const f = await pickFile(); if (f) await fromBytes(f); return; }
    setError({ message: c.message });
  };

  // WHY an effect and not a click: the listing page's button has already been pressed; the lookup starts as the flow opens.
  useEffect(() => { if (start) void inspect({ listingId: start.listingId }); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, on open

  const add = async () => {
    if (!b || !insp) return;
    // WHY a second copy when the page is already here in another version: the same page added twice is two pages, never a silent replace.
    const mode = start?.own ? 'own' : insp.existing ? 'second-copy' : 'add';
    setBusy('add'); setError(null);
    try {
      const r = await b.add(insp.inspectId, mode);
      if (!r.ok) { fail(r.code, r.message, () => { void add(); }); return; }
      // WHY refresh then close: the new page must be in the list behind this popup the moment it goes.
      await refreshPages();
      // A caller with its own "added" words stays where it is; everyone else lands on the new page, which can look
      // exactly like one they already had.
      if (onAdded) onAdded(insp.name);
      else dispatch({ type: 'PAGE_OPENED', pageId: r.pageId });
      onClose();
    } catch {
      setError({ message: 'Could not add this page. Try again.', again: () => { void add(); } });
    } finally { setBusy(null); }
  };

  const browse = () => {
    // WHY close the Pages screens first: the marketplace opens under them otherwise and would never be seen.
    onClose();
    // Closes an open page's screen too, not only the list.
    dispatch({ type: 'PAGE_VIEW_CLOSED' });
    askForPagesTab();
    window.dispatchEvent(new Event(OPEN_MARKETPLACE_EVENT));
  };

  if (step === 'menu') {
    return <AddPopupD1 onClose={onClose} screen={screens.menu}
      onCreate={() => { onClose(); onCreate(); }} onBrowse={browse} onImport={() => setStep('paste')} />;
  }
  if (step === 'paste') {
    const status = busy === 'inspect' ? <LoadingState what="the page" verb="Checking" variant="inline" />
      : error ? <Failure error={error} /> : null;
    return <AddPaste onClose={onClose} screen={screens.paste} link={link} onLink={(v) => { setLink(v); setError(null); }}
      onContinue={() => { void inspect({ link: link.trim() }); }} onOpenFile={() => { void openFile(); }} onDropFile={(f) => { void fromBytes(f); }}
      busy={busy === 'inspect'} status={status} />;
  }
  if (!insp) {
    // The undrawn "looking it up" and "could not" states of Install / Create your own, in the app's shared parts (no new design).
    if (step !== 'listing') return null;
    return (
      <Dialog open onClose={onClose} size="panel" screen={screens.confirm} layer={layer} title="Add a page">
        {busy === 'inspect' || !error ? <LoadingState what="the page" verb="Checking" variant="inline" /> : <Failure error={error} />}
      </Dialog>
    );
  }
  const same = !start?.own && insp.existing?.relation === 'same-content';
  // Notices the drawings do not have: the app's own Callout and shared loading / error parts, in the place where the lists sit.
  const already = same ? <Callout tone="info">You already have this page.</Callout>
    : insp.existing && !start?.own ? <Callout tone="info">You already have a page like this. Adding it makes a second copy.</Callout> : null;
  // WHY before Add: every page added here is someone else's, and the Android app cannot open those yet (no wall).
  const computerOnly = isAndroid() && foreignPageNeedsWall(true)
    ? <Callout tone="info">This page comes from someone else. For now it can only be opened on your computer.</Callout> : null;
  const status = busy === 'add' ? <LoadingState what={insp.name} verb="Adding" variant="inline" />
    : error ? <Failure error={error} />
    : already || computerOnly ? <>{already}{computerOnly}</> : null;
  return <AddConfirm name={insp.name} connects={insp.connects} programs={insp.programs.map((p) => p.file)} screen={screens.confirm} layer={layer}
    onClose={onClose} onAdd={() => { void add(); }} canAdd={!same && busy !== 'add'} status={status} />;
}

/** A button that opens Add a page. `render` draws the caller's own button (the library's small one, the side list's wide one) so
 *  each keeps its look; both say "Add a page" and open the same popup (owner: "both buttons must say and do the same thing").
 *  `registerScreen`: only one of the two is mounted for pictures at a time, so only the library's registers the screen name. */
export function AddPageButton({ render, onCreate, registerScreen }: { render: (open: () => void) => React.ReactNode; onCreate: () => void; registerScreen?: boolean }) {
  const [open, setOpen] = useState(false);
  // WHY literal names: tests/shoot-screens.test.ts finds registrations by reading the source text.
  useScreenOpen('pages/library/add', () => setOpen(true), undefined, !!registerScreen);
  return (
    <>
      {render(() => setOpen(true))}
      {open && <AddFlow onClose={() => setOpen(false)} onCreate={onCreate}
        screens={{ menu: 'pages/library/add', paste: 'pages/library/add', confirm: 'pages/library/add' }} /* WHY one name: the three steps are one flow, and shoot proves a picture by the name on screen */ />}
    </>
  );
}
