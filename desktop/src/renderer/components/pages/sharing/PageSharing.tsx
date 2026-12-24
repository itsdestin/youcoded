// Page settings → Sharing, wired to the real share record (pages sharing task 17, slices 2 and 3).
//
// WHY this file: ShareDesignsR2.tsx holds the approved drawings as plain components that take their words as props; this file
// is the only place that knows where those words come from (`pageShare:state`, prepare, publish) and what happens when
// something goes wrong. Nothing here is drawn that the drawings did not show, except the shared loading and error parts the
// app already has (listed in the task report as undrawn states).
import React, { useState } from 'react';
import { SectionLabel, LoadingState, ErrorState, Button, Callout } from '../../ui';
import { useScreenOpen } from '../../../shoot-mode';
import { isAndroid } from '../../../platform';
import type { ListingView, PageShareBridge } from '../../../../shared/page-share-types';
import type { PageSummary } from '../../../../shared/pages-types';
import { signInName } from './SharePieces';
import { SettingsSharingR2, SharingPageR2, PublishPopupR2, ListingDetails, hasSummary, type ShareDone, type ShareStep, type Who } from './ShareDesignsR2';
import { AddFlow } from './PageAdd';
import ConnectGithubModal from '../../ConnectGithubModal';
import { openAddress, pageShareBridge, pageShareChanged, saveAsFile, usePageShare, type ShareView } from './use-page-share';
import { copyText } from '../../context-menu/clipboard';
import { announceFailed } from '../../../utils/announce';

const copyLink = (url: string) => { void copyText(url).then((ok) => { if (!ok) announceFailed('copy'); }); };

/** A saved file leaves nothing on screen, so this says what to do with it. */
const SavedNote = ({ fileName }: { fileName: string }) =>
  <Callout tone="info">Saved {fileName}. Send it to them; they open it with Add a page &gt; Import a shared page.</Callout>;

/** The one large row in Page settings, or — while the answer is on its way or failed — the shared loading / error part under
 *  the same "Sharing" label, so the section never jumps in and out. */
export function PageSharingRow({ share, retry, onOpen, onShare }: { share: ShareView; retry: () => void; onOpen: () => void; onShare: () => void }) {
  if (share.kind === 'loading' || share.kind === 'failed') {
    return (
      <section className="flex flex-col gap-2" data-share-settings={share.kind}>
        <SectionLabel>Sharing</SectionLabel>
        {share.kind === 'loading'
          ? <LoadingState what="sharing" variant="inline" />
          : <ErrorState variant="inline" message={share.message} onRetry={retry} />}
      </section>
    );
  }
  // WHY nothing for a page from someone else: publishing it is always refused (NOT_YOURS), so the row would offer a button that always fails.
  if (share.kind === 'none' && share.notYours) return null;
  return <SettingsSharingR2 share={share.kind === 'none' ? { mode: 'none' } : { mode: share.kind, url: share.url, version: share.version, installs: share.installs, unpublished: share.unpublished }} onOpen={onOpen} onShare={onShare} />;
}

/** The page behind the row. "Share in the marketplace" and "Publish changes" open the Share flow. */
export function PageSharingPage({ page, share, onShare }: { page: PageSummary; share: Extract<ShareView, { kind: 'link' | 'public' }>; onShare: () => void }) {
  const pageId = page.id;
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const [listing, setListing] = useState<ListingView | null>(null);
  const [addStart, setAddStart] = useState<{ listingId: string; own?: boolean } | null>(null);
  const [opening, setOpening] = useState(false);
  const view = async () => {
    if (opening) return;
    setOpening(true);
    try {
      const r = await pageShareBridge()?.listing(pageId);
      if (r?.ok && r.listing) { setListing(r.listing); return; }
    } catch { /* benign: no answer reads as "the marketplace does not know it", handled just below */ } finally { setOpening(false); }
    openAddress(share.url);
  };
  const save = async () => {
    setSaveError(null); setSavedAs(null);
    const r = await saveAsFile(pageId);
    if (r.ok) setSavedAs(r.fileName);
    // WHY cancelled is silent: closing the Save window is the person's own answer, not a failure.
    else if (!r.cancelled) setSaveError(r.message);
  };
  return (
    <div className="flex flex-col gap-2">
      {saveError && <ErrorState variant="inline" message={saveError} onRetry={() => { void save(); }} />}
      {savedAs && <SavedNote fileName={savedAs} />}
      <SharingPageR2
        share={{ mode: share.kind, url: share.url, version: share.version, installs: share.installs, unpublished: share.unpublished }}
        onCopy={() => copyLink(share.url)}
        // WHY hidden on Android (owner): its app cannot offer a Save window or a download to the person.
        onSave={isAndroid() ? undefined : () => { void save(); }}
        onShare={onShare}
        // WHY ask the marketplace first (owner, 2026-12-11): when its list knows this page the full listing page opens; when it does not
        // (not accepted yet, or no connection and nothing saved) the listing's web address opens in the browser, as it did before the catalog.
        onView={() => { void view(); }}
        onPublish={onShare} />
      {listing && (
        <ListingDetails layer={3} screen="pages/library/settings" onClose={() => setListing(null)}
          facts={{
            name: listing.name, description: listing.description, icon: listing.icon, installs: listing.installs,
            can: listing.connections.filter((c) => c.kind !== 'files'),
            needs: [...new Set(listing.connections.map(signInName).filter((n): n is string => !!n))],
            author: listing.owner, ...(listing.forkedFrom ? { forkedFrom: listing.forkedFrom } : {}),
            onInstall: () => setAddStart({ listingId: listing.id }),
            onCreateOwn: () => setAddStart({ listingId: listing.id, own: true }),
          }} />
      )}
      {addStart && (
        <AddFlow layer={3} start={addStart} onClose={() => setAddStart(null)} onCreate={() => setAddStart(null)}
          // WHY the settings name: this popup opens from the listing page inside Page settings, so a picture proves it by that screen's name.
          screens={{ menu: 'pages/library/settings', paste: 'pages/library/settings', confirm: 'pages/library/settings' }} />
      )}
    </div>
  );
}

/** "Your saved entries (14 bills, 3 accounts)": what the "Your entries" switch would carry, named from the page's real contents. */
function entriesWords(entries: Prepared['entries']): string | null {
  // "gateCode" / "gate_code" → "gate code". A single saved value has no count, only its name.
  const words = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().trim() || key;
  const parts = entries.filter((e) => e.single || e.count > 0).map((e) => (e.single ? words(e.key) : `${e.count} ${words(e.key)}`));
  if (parts.length === 0) return null;
  // Listed in brackets: these are the page's own storage names ("done"), which do not read as words in a sentence.
  return `Your saved entries (${parts.join(', ')})`;
}

type Prepared = Extract<Awaited<ReturnType<PageShareBridge['prepare']>>, { ok: true }>;
type Published = Extract<Awaited<ReturnType<PageShareBridge['publish']>>, { ok: true }>;

/** The Share flow: prepare a copy (step 1: what was done, the "Your entries" switch), choose who can get it (step 2), publish
 *  (step 3: the result). Nothing is written anywhere until the person picks a row in step 2. */
export function ShareFlow({ pageId, name, onClose, screen = 'pages/library/settings/share', layer }: { pageId: string; name: string; onClose: () => void; screen?: string; layer?: 2 | 3 }) {
  const b = pageShareBridge();
  const [step, setStep] = useState<ShareStep>('summary');
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [prepError, setPrepError] = useState<string | null>(null);
  const [include, setInclude] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; again: () => void; noGithub?: boolean } | null>(null);
  const [result, setResult] = useState<{ who: Who; r: Published } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const prepId = React.useRef<string | null>(null);

  // WHY prepare when the popup opens: step 1 shows what the assistant did, which is only known after the copy is made.
  React.useEffect(() => {
    let live = true;
    if (!b) { setPrepError('Sharing is not available here.'); return; }
    setPrep(null); setPrepError(null);
    // Trying again: the copy being replaced is held in the app until it is thrown away.
    if (prepId.current) { void b.discard(prepId.current); prepId.current = null; }
    b.prepare(pageId).then((a) => {
      if (!live) { if (a.ok) void b.discard(a.prepId); return; }
      if (!a.ok) { setPrepError(a.message); return; }
      prepId.current = a.prepId; setPrep(a);
      if (!a.tooBig && !hasSummary({ changes: a.changes, entriesLine: entriesWords(a.entries) })) setStep('who');
    }).catch(() => { if (live) setPrepError('Could not get this page ready to share.'); });
    return () => { live = false; };
  }, [pageId, attempt]); // eslint-disable-line react-hooks/exhaustive-deps -- b is the window's bridge, stable for the page's life

  // WHY discard on close: a prepared copy is held in the app until it is used or thrown away.
  const close = () => { if (prepId.current && b) void b.discard(prepId.current); onClose(); };

  const publish = async (who: Who) => {
    if (!b || !prepId.current) return;
    setBusy(true); setError(null); setSavedAs(null);
    try {
      const r = await b.publish(prepId.current, who === 'public' ? 'everyone' : 'private', include);
      // WHY the file offer: a link and the marketplace need GitHub, a file does not, so "Try again" alone was a dead end.
      if (!r.ok) { setError({ message: r.message, again: () => { void publish(who); }, noGithub: r.code === 'NO_GITHUB' }); return; }
      setResult({ who, r }); setStep('done');
      // WHY: the Sharing row behind this popup must now say "Shared with a link" / "Public in the marketplace".
      pageShareChanged(pageId);
    } catch {
      setError({ message: 'Could not share this page. Try again.', again: () => { void publish(who); } });
    } finally { setBusy(false); }
  };

  const saveFile = async () => {
    const s = await saveAsFile(pageId, include);
    // Closing the Save window is the person's own answer, not a failure, so any notice stays as it was. A saved
    // file clears it: the red "GitHub is not connected" left standing read as if the save had failed too.
    if (s.ok) { setError(null); setSavedAs(s.fileName); }
    else if (!s.cancelled) setError({ message: s.message, again: () => { setError(null); void saveFile(); } });
  };

  const loading = !prep && !prepError;
  let status: React.ReactNode = null;
  if (prepError) status = <ErrorState variant="inline" message={prepError} onRetry={() => setAttempt((n) => n + 1)} />;
  else if (loading) status = <LoadingState what="your page" verb="Getting" variant="inline" />;
  else if (busy) status = <LoadingState what={name} verb="Sharing" variant="inline" />;
  else if (prep?.tooBig && step === 'summary') status = <ErrorState variant="inline" message="This page is larger than 20 MB, so it cannot be shared." onRetry={() => setAttempt((n) => n + 1)} />;
  else if (error) status = <ErrorState variant="inline" message={error.message} onRetry={error.again}
    moreActions={error.noGithub ? [
      { label: 'Connect GitHub\u2026', onClick: () => setConnecting(true) },
      ...(isAndroid() ? [] : [{ label: 'Save as a file', onClick: () => { void saveFile(); } }]),
    ] : undefined} />;
  else if (savedAs) status = <SavedNote fileName={savedAs} />;

  const r = result?.r;
  const done: ShareDone | undefined = result && r ? {
    who: result.who,
    pending: r.mode === 'public' && r.status === 'submitted',
    link: r.mode === 'private' ? r.url : (r.listingUrl ?? r.prUrl),
    installs: null, // the marketplace cannot give a count yet; never a made-up number
    onCopy: () => copyLink(r.mode === 'private' ? r.url : (r.listingUrl ?? r.prUrl)),
    onView: () => openAddress(r.mode === 'private' ? r.url : (r.listingUrl ?? r.prUrl)),
    onSave: isAndroid() ? undefined : () => { void saveFile(); },
  } : undefined;

  return (
    <>
    <PublishPopupR2 name={name} step={step} layer={layer} screen={screen} onClose={close}
      onBack={() => { setError(null); setSavedAs(null); setStep('summary'); }}
      statusOnly={loading || !!prepError || busy || (!!prep?.tooBig && step === 'summary')}
      footerBusy={loading || !!prepError || busy}
      status={status}
      summary={prep ? {
        changes: prep.changes, entriesLine: entriesWords(prep.entries), includeEntries: include, onIncludeEntries: setInclude,
        onContinue: prep.tooBig ? undefined : () => setStep('who'),
      } : undefined}
      onPick={(who) => { void publish(who); }}
      done={done} />
    {/* Connecting only clears the notice: nothing is published until the person picks a row again. */}
    {connecting && <ConnectGithubModal signInAgain layer={layer} onClose={() => setConnecting(false)} onConnected={() => setError(null)} />}
    </>
  );
}

/** The Share button in a page's top band, beside its settings cog. It opens the same three-step popup as the Sharing row.
 *  WHY it draws nothing until the share state is known, and nothing for a page from someone else, a built-in page or a failed read:
 *  every one of those would be a button that cannot work. The look is the approved drawing's (a small secondary button). */
export function PageShareButton({ pageId, name }: { pageId: string; name: string }) {
  const { view } = usePageShare(pageId);
  const [open, setOpen] = useState(false);
  // WHY literal name: tests/shoot-screens.test.ts finds registrations by reading the source text.
  useScreenOpen('pages/page/page-money/share', () => setOpen(true));
  const offered = (view.kind === 'none' && !view.notYours) || view.kind === 'link' || view.kind === 'public';
  return (
    <>
      {offered && <Button size="sm" variant="secondary" className="shrink-0" data-share-start onClick={() => setOpen(true)} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>Share</Button>}
      {open && <ShareFlow pageId={pageId} name={name} screen="pages/page/page-money/share" onClose={() => setOpen(false)} />}
    </>
  );
}
