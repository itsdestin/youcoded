// Page settings → Sharing, wired to the real share record (pages sharing task 17, slices 2 and 3).
//
// WHY this file: ShareDesignsR2.tsx holds the approved drawings as plain components that take their words as props; this file
// is the only place that knows where those words come from (`pageShare:state`, prepare, publish) and what happens when
// something goes wrong. Nothing here is drawn that the drawings did not show, except the shared loading and error parts the
// app already has (listed in the task report as undrawn states).
import React, { useState } from 'react';
import { SectionLabel, LoadingState, ErrorState, Button } from '../../ui';
import { useScreenOpen } from '../../../shoot-mode';
import { isAndroid } from '../../../platform';
import type { PageShareBridge } from '../../../../shared/page-share-types';
import type { PageSummary } from '../../../../shared/pages-types';
import { signInName } from './SharePieces';
import { SettingsSharingR2, SharingPageR2, PublishPopupR2, ListingDetails, type ShareDone, type ShareStep, type Who } from './ShareDesignsR2';
import { copyText, openAddress, pageShareBridge, pageShareChanged, saveAsFile, usePageShare, type ShareView } from './use-page-share';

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
  const [listing, setListing] = useState(false);
  const save = async () => {
    setSaveError(null);
    const r = await saveAsFile(pageId);
    // WHY cancelled is silent: closing the Save window is the person's own answer, not a failure.
    if (!r.ok && !r.cancelled) setSaveError(r.message);
  };
  return (
    <div className="flex flex-col gap-2">
      {saveError && <ErrorState variant="inline" message={saveError} onRetry={() => { void save(); }} />}
      <SharingPageR2
        share={{ mode: share.kind, url: share.url, version: share.version, installs: share.installs, unpublished: share.unpublished }}
        onCopy={() => { void copyText(share.url); }}
        // WHY hidden on Android (owner): its app cannot offer a Save window or a download to the person.
        onSave={isAndroid() ? undefined : () => { void save(); }}
        onShare={onShare}
        // WHY the page's own facts, in the app: with no marketplace catalog yet there is no real listing to read, so the listing page is
        // drawn from what this computer knows about the page it shared (its name, words, connections and the share record). The
        // catalog-only parts (preview picture, version notes, ratings) are left out; the install count is drawn only when known.
        onView={() => setListing(true)}
        onPublish={onShare} />
      {listing && (
        <ListingDetails layer={3} screen="pages/library/settings" onClose={() => setListing(false)}
          facts={{
            name: page.name, description: page.description, icon: page.icon, installs: share.installs,
            can: (page.connections ?? []).filter((c) => c.kind !== 'files'),
            needs: [...new Set((page.connections ?? []).map(signInName).filter((n): n is string => !!n))],
          }} />
      )}
    </div>
  );
}

/** "Your 14 bills and 3 accounts": what the "Your entries" switch would carry, named from the page's real contents. */
function entriesWords(entries: Array<{ key: string; count: number }>): string | null {
  const parts = entries.filter((e) => e.count > 0).map((e) => `${e.count} ${e.key}`);
  if (parts.length === 0) return null;
  return `Your ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`}`;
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
  const [error, setError] = useState<{ message: string; again: () => void } | null>(null);
  const [result, setResult] = useState<{ who: Who; r: Published } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const prepId = React.useRef<string | null>(null);

  // WHY prepare when the popup opens: step 1 shows what the assistant did, which is only known after the copy is made.
  React.useEffect(() => {
    let live = true;
    if (!b) { setPrepError('Sharing is not available here.'); return; }
    setPrep(null); setPrepError(null);
    b.prepare(pageId).then((a) => {
      if (!live) { if (a.ok) void b.discard(a.prepId); return; }
      if (!a.ok) { setPrepError(a.message); return; }
      prepId.current = a.prepId; setPrep(a);
    }).catch(() => { if (live) setPrepError('Could not get this page ready to share.'); });
    return () => { live = false; };
  }, [pageId, attempt]); // eslint-disable-line react-hooks/exhaustive-deps -- b is the window's bridge, stable for the page's life

  // WHY discard on close: a prepared copy is held in the app until it is used or thrown away.
  const close = () => { if (prepId.current && b) void b.discard(prepId.current); onClose(); };

  const publish = async (who: Who) => {
    if (!b || !prepId.current) return;
    setBusy(true); setError(null);
    try {
      const r = await b.publish(prepId.current, who === 'public' ? 'everyone' : 'private', include);
      if (!r.ok) { setError({ message: r.message, again: () => { void publish(who); } }); return; }
      setResult({ who, r }); setStep('done');
      // WHY: the Sharing row behind this popup must now say "Shared with a link" / "Public in the marketplace".
      pageShareChanged(pageId);
    } catch {
      setError({ message: 'Could not share this page. Try again.', again: () => { void publish(who); } });
    } finally { setBusy(false); }
  };

  const loading = !prep && !prepError;
  let status: React.ReactNode = null;
  if (prepError) status = <ErrorState variant="inline" message={prepError} onRetry={() => setAttempt((n) => n + 1)} />;
  else if (loading) status = <LoadingState what="your page" verb="Getting" variant="inline" />;
  else if (busy) status = <LoadingState what={name} verb="Sharing" variant="inline" />;
  else if (prep?.tooBig && step === 'summary') status = <ErrorState variant="inline" message="This page is larger than 20 MB, so it cannot be shared." onRetry={() => setAttempt((n) => n + 1)} />;
  else if (error) status = <ErrorState variant="inline" message={error.message} onRetry={error.again} />;

  const r = result?.r;
  const done: ShareDone | undefined = result && r ? {
    who: result.who,
    pending: r.mode === 'public' && r.status === 'submitted',
    link: r.mode === 'private' ? r.url : (r.listingUrl ?? r.prUrl),
    installs: null, // the marketplace cannot give a count yet; never a made-up number
    onCopy: () => { void copyText(r.mode === 'private' ? r.url : (r.listingUrl ?? r.prUrl)); },
    onView: () => openAddress(r.mode === 'private' ? r.url : (r.listingUrl ?? r.prUrl)),
    onSave: isAndroid() ? undefined : () => { void saveAsFile(pageId, include); },
  } : undefined;

  return (
    <PublishPopupR2 name={name} step={step} layer={layer} screen={screen} onClose={close}
      onBack={() => { setError(null); setStep('summary'); }}
      statusOnly={loading || !!prepError || busy || (!!prep?.tooBig && step === 'summary')}
      footerBusy={loading || !!prepError || busy}
      status={status}
      summary={prep ? {
        changes: prep.changes, entriesLine: entriesWords(prep.entries), includeEntries: include, onIncludeEntries: setInclude,
        onContinue: prep.tooBig ? undefined : () => setStep('who'),
      } : undefined}
      onPick={(who) => { void publish(who); }}
      done={done} />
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
