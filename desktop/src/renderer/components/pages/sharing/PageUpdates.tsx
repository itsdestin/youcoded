// Updates to a page that came from elsewhere: the banner, the "Update <name>" popup, the dot in the side list, and the keep-my-changes
// controls in the page's chat (pages sharing task 17, slice 5). Wired to `pageshare:updates`, its push `pageshare:update-changed`,
// `pageshare:update-apply` and `pageshare:keep-changes`.
//
// WHY this file: ShareDesignsR2.tsx holds the approved banner and popup as plain components that take props; this file is the only
// place that knows where their facts come from and what happens when a press fails. Anything the drawings do not show (an Update
// running, an Update failing, the keep-my-changes controls) uses the app's shared parts and is listed in the task report.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Callout, ErrorState, LoadingState } from '../../ui';
import type { UpdateChangedEntry, UpdateApplyAnswer } from '../../../../shared/page-share-types';
import { UpdateBannerR2, UpdateRailDot, type UpdateChoice } from './ShareDesignsR2';
import { useScreenOpen } from '../../../shoot-mode';
import { pageShareBridge } from './use-page-share';

// ── The list of pages with a newer version ─────────────────────────────────
// WHY one store for every reader: the side list's dots and the open page's banner read the same list, and the push must reach both.
let list: UpdateChangedEntry[] = [];
const later = new Set<string>(); // WHY memory only: "Later" hides the banner until the app is opened again (the owner's rule); main keeps the same promise.
const subs = new Set<() => void>();
let startedFor: unknown = null;
let stop: (() => void) | null = null;
let version = 0;
const emit = () => { version += 1; subs.forEach((f) => f()); };

function start() {
  const b = pageShareBridge();
  // WHY keyed by the bridge: a window has one bridge for its whole life, so this starts once; a different bridge (a test's) starts afresh.
  if (!b || startedFor === b) return;
  stop?.();
  startedFor = b;
  list = [];
  // benign: no list is the same as no updates; the next push or the next open fills it
  b.updates().then((l) => { if (startedFor === b) { list = l; emit(); } }).catch(() => {});
  stop = b.onUpdateChanged((l) => { list = l; emit(); });
}

function useUpdateList(): UpdateChangedEntry[] {
  useEffect(() => { start(); }, []);
  useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => version);
  return list;
}

/** Whether a page has a newer version waiting (the dot in the side list shows even after "Later"). */
function usePageHasUpdate(pageId: string): boolean {
  return useUpdateList().some((u) => u.pageId === pageId);
}

/** The banner for the open page, its popup and what pressing each button does. Returns null when there is nothing to say. */
export function PageUpdateBanner(props: BannerProps) {
  // WHY keyed: an open popup, a running press and its error belong to one page, never the next one shown.
  return <Banner key={props.pageId} {...props} />;
}

type BannerProps = { pageId: string; name: string; onKeepChanges: (message: string) => void };

function Banner({ pageId, name, onKeepChanges }: BannerProps) {
  const entry = useUpdateList().find((u) => u.pageId === pageId);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; again: () => void } | null>(null);
  // WHY literal name: tests/shoot-screens.test.ts finds registrations by reading the source text. The popup opens by this name for its picture.
  useScreenOpen('pages/page/page-money/update-review', () => setReview(true));
  const hidden = later.has(pageId);
  if (!entry || hidden) return null;

  const run = async (choice: 'update' | UpdateChoice, where: 'banner' | 'review') => {
    const b = pageShareBridge();
    if (!b) { setError({ message: 'Updating is not available here.', again: () => { void run(choice, where); } }); return; }
    setBusy(choice); setError(null);
    try {
      const r: UpdateApplyAnswer = await b.updateApply(pageId, choice, entry.contentId);
      if (!r.ok) { setError({ message: r.message, again: () => { void run(choice, where); } }); return; }
      setReview(false);
      if (choice === 'keep-changes' && r.chatMessage) onKeepChanges(r.chatMessage);
      // WHY ask again: after an Update, Replace or Keep mine main re-checks and pushes the new list; this makes the banner go at once.
      const l = await b.updates().catch(() => null); // benign: the push that follows main's re-check carries the same list
      if (l) { list = l; emit(); }
    } catch {
      setError({ message: 'Could not update this page. Try again.', again: () => { void run(choice, where); } });
    } finally { setBusy(null); }
  };

  const status = busy === 'update' ? <LoadingState what={name} verb="Updating" variant="inline" />
    : error && !review ? <ErrorState variant="inline" message={error.message} onRetry={error.again} /> : undefined;
  const reviewStatus = busy ? <LoadingState what={name} verb="Updating" variant="inline" />
    : error ? <ErrorState variant="inline" message={error.message} onRetry={error.again} /> : undefined;

  return (
    <UpdateBannerR2 name={name} changed={entry.changed} screen="pages/page/page-money/update-review"
      onLater={() => { later.add(pageId); emit(); void pageShareBridge()?.updateApply(pageId, 'later').catch(() => {}); /* benign: the banner is hidden here either way */ }}
      onUpdate={() => { void run('update', 'banner'); }}
      reviewOpen={review} onReview={(o) => { setReview(o); if (!o) setError(null); }}
      onChoose={(c) => { void run(c, 'review'); }}
      status={status} reviewStatus={reviewStatus} />
  );
}

/** The dot on a page's row in the side list. */
export function RailUpdateDot({ pageId }: { pageId: string }) {
  return usePageHasUpdate(pageId) ? <UpdateRailDot /> : null;
}

/** True while the banner is drawn for this page (the page's frame gives up the room for it). */
export function usePageBannerShown(pageId: string | null): boolean {
  const l = useUpdateList();
  return !!pageId && l.some((u) => u.pageId === pageId) && !later.has(pageId);
}

// ── Keep my changes, in the page's chat ────────────────────────────────────
/** Whether a keep-my-changes version is waiting for the person's answer (started in this run or before the app was closed). */
export function useKeepPending(pageId: string | null, bump: number): [boolean, (v: boolean) => void] {
  // WHY the answer carries its page: it must never show on the next page, and it must stay up while the same page is asked again.
  const [waiting, setWaiting] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const b = pageShareBridge();
    if (!pageId || !b) return;
    // benign: no answer means no controls; main's own refusal at the next press still protects the person's files
    b.keepChanges(pageId, 'pending').then((a) => { if (live) setWaiting(a.ok && !!a.pending ? pageId : null); }).catch(() => {});
    return () => { live = false; };
  }, [pageId, bump]);
  // A press that finishes after another page is shown may only take down its own page's controls.
  const setPending = useCallback((v: boolean) => setWaiting((cur) => (v ? pageId : cur === pageId ? null : cur)), [pageId]);
  return [pageId !== null && waiting === pageId, setPending];
}

/** Keep this version / Put back, held above the chat's message box while an updated copy waits for an answer. */
export function KeepChangesTray({ pageId, name, onDone }: { pageId: string; name: string; onDone: () => void }) {
  const [busy, setBusy] = useState<'keep' | 'put-back' | null>(null);
  const [error, setError] = useState<{ message: string; details?: string; again: () => void } | null>(null);
  const press = useCallback(async (action: 'keep' | 'put-back') => {
    const b = pageShareBridge();
    if (!b) { setError({ message: 'Keeping changes is not available here.', again: () => { void press(action); } }); return; }
    setBusy(action); setError(null);
    try {
      const r = await b.keepChanges(pageId, action);
      if (!r.ok) { setError({ message: r.message, details: r.problems?.join('\n'), again: () => { void press(action); } }); return; }
      onDone();
    } catch {
      setError({ message: 'Could not finish. Try again.', again: () => { void press(action); } });
    } finally { setBusy(null); }
  }, [pageId, onDone]);
  return (
    // WHY an opaque backing (bg-canvas): the notice is tinted, not solid, and sits over the chat's messages; without it their words show through.
    <div className="flex flex-col gap-2 rounded-lg bg-canvas" data-keep-changes>
      {error && <ErrorState variant="inline" message={error.message} details={error.details} onRetry={error.again} />}
      <Callout tone="info" compact
        actions={<>
          <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => { void press('put-back'); }}>Put back</Button>
          <Button size="sm" disabled={!!busy} onClick={() => { void press('keep'); }}>Keep this version</Button>
        </>}>
        {busy ? <LoadingState what={name} verb={busy === 'keep' ? 'Keeping' : 'Putting back'} variant="inline" /> : `This is the updated ${name}.`}
      </Callout>
    </div>
  );
}
