// Pages sharing: the approved drawings (design round 2, 2026-12-09) as plain components that take their words as props.
// WHY props: PageSharing / PageAdd / PageUpdates are the only places that know where the words come from (the real share record,
// prepare, publish); nothing here holds sample text or calls a backend. Built from the app's own parts.
//
// Rules this round (owner, 2026-12-08): the marketplace is the PRIMARY way to share and private is second;
// "Not reviewed" appears once per screen; "Create your own", never "your version"; a public page has a
// public link and no private link control.
import React, { useState } from 'react';
import {
  Button, CARD_LEVEL_1, Callout, Dialog, OneJobCard, OneJobHint, OneJobLabel, OneJobText, SectionLabel, SettingRow, TextInput, Toggle,
} from '../../ui';
import { DetailPage, DetailActions, DetailIdentity } from '../../marketplace/DetailPage';
import { CapabilityIcon } from '../../marketplace/type-icons';
import { useOfflineInstall } from '../../marketplace/InstallFavoriteCorner';
import { CountChip } from '../../marketplace/FactChips';
import { AuthorBadge } from '../../marketplace/TrustBadges';
import {
  ConnectsContent, LabelledBox, NotReviewedChip, PageTile, PreparedList, ProgramsContent,
} from './SharePieces';
import { installsWords, plainLink } from './use-page-share';
import { describeConnection } from '../page-connections';
import type { PageIcon, PageConnection } from '../../../../shared/pages-types';


/** A tick, for finished states (the same drawing round 1 used). */
function Done({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-sm font-medium text-fg">
      <svg className="w-4 h-4 shrink-0 text-fg-dim" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 13 4 4 10-11" /></svg>
      {children}
    </div>
  );
}

// ── A. Publish popup: three steps ───────────────────────────────────────────
// The two line drawings the Add a page rows use, shared by every large nav row of this file.
const ADD_PATHS = {
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  store: 'M4 9l1-5h14l1 5M4 9v10h16V9M4 9h16',
};
/** The large icon tile of the Add a page popup's rows, shared so the "Who can get this?" rows are the same rows (Destin round 3:
 *  "switch this ... to styling of add page menu"). */
function NavTile({ d }: { d: string }) {
  return <span className="inline-flex w-9 h-9 rounded-md bg-inset border border-edge-dim items-center justify-center">{glyph(d)}</span>;
}

export type Who = 'public' | 'private';
export type ShareStep = 'summary' | 'who' | 'done';
export type ShareDone = {
  who: 'public' | 'private';
  /** public only: the marketplace is still checking it ("submitted"), so it is not called shared yet. */
  pending?: boolean;
  link: string; installs?: number | null;
  onCopy: () => void; onView?: () => void;
  /** absent where a file cannot be saved (the Android app) */
  onSave?: () => void;
};

/** Whether step 1 has anything to show. */
export const hasSummary = (s: { changes: string[]; entriesLine: string | null }) => s.changes.length > 0 || !!s.entriesLine;

/** The Share popup, three steps, as drawn. Every word that was a Money sample is now a prop; the state machine (what step, what is
 *  loading, what failed) lives in `ShareFlow` (PageSharing.tsx), which passes `status` for anything the drawings do not show
 *  (the shared loading and error parts) and `body` to say whether the steps' own content or just that status is drawn. */
export function PublishPopupR2({ name, step, layer, onBack, onClose, screen, summary, onPick, done, status, statusOnly, footerBusy }: {
  name: string; step: ShareStep; layer?: 2 | 3; onBack?: () => void; onClose: () => void; screen: string;
  summary?: { changes: string[]; entriesLine: string | null; includeEntries: boolean; onIncludeEntries: (on: boolean) => void; onContinue?: () => void };
  onPick?: (who: Who) => void; done?: ShareDone;
  status?: React.ReactNode; statusOnly?: boolean; footerBusy?: boolean;
}) {
  // With nothing changed and no entries, step 1 would be an empty popup, so it is not counted or gone back to.
  const skipped = !!summary && !hasSummary(summary);
  const n = (step === 'summary' ? 1 : step === 'who' ? 2 : 3) - (skipped && step !== 'summary' ? 1 : 0);
  const stack = 'flex flex-col gap-2 [&>*]:w-full';
  // WHY the footer only on step 1 and the last: the "who" step is two rows that go on when pressed (the Add a page popup's
  // way), and its way back is the popup's own back arrow (guide "A page inside a popup"), not a button.
  const footer = footerBusy ? undefined : step === 'summary'
    ? (summary?.onContinue ? <div className={stack}><Button onClick={summary.onContinue}>Continue</Button></div> : undefined)
    : step === 'done' ? <div className={stack}><Button onClick={onClose}>Done</Button></div> : undefined;
  return (
    <Dialog open onClose={onClose} size="panel" layer={layer} screen={screen} title={`Share ${name}`}
      subtitle={`Step ${n} of ${skipped ? 2 : 3}`} onBack={step === 'who' && !skipped ? onBack : undefined} footer={footer}>
      {status}
      {!statusOnly && step === 'summary' && summary && (
        // WHY this shape (Destin: "Include what I typed into the page as starter content ... very confusing"; guide "Writing
        // something others will read" + "Choosing what goes with something", reference Submit a ticket → Include with ticket):
        // a label over one card of what was done, a label over one card whose single row names the real things the switch adds.
        <div className="flex flex-col gap-4">
          {summary.changes.length > 0 && (
            <section>
              <SectionLabel className="mb-2">What the assistant did</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3`}><PreparedList lines={summary.changes} /></div>
            </section>
          )}
          {/* WHY left out with no entries: there is nothing for the switch to add, and no approved words for an empty one. */}
          {summary.entriesLine && (
            <section>
              <SectionLabel className="mb-2">Include with the page</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3`}>
                <SettingRow variant="item" title="Your entries" description={`${summary.entriesLine}. Off: they are left out. Anything written on the page itself is still included.`}
                  control={<Toggle checked={summary.includeEntries} onChange={summary.onIncludeEntries} aria-label="Include your entries" />} />
              </div>
            </section>
          )}
        </div>
      )}
      {!statusOnly && step === 'who' && (
        <div className="flex flex-col gap-2">
          <SettingRow variant="nav" icon={<NavTile d={ADD_PATHS.store} />} title="Everyone, in the marketplace" description="Anyone can find and add it"
            onClick={() => onPick?.('public')} />
          <SettingRow variant="nav" icon={<NavTile d={ADD_PATHS.link} />} title="Only people I send it to" description="A private link, or a file"
            onClick={() => onPick?.('private')} />
          {/* WHY said here: "only people I send it to" read as a shared list both would edit. */}
          <div className="text-xs text-fg-muted leading-relaxed">They get their own copy. What each of you adds stays separate.</div>
        </div>
      )}
      {!statusOnly && step === 'done' && done && (
        <section>
          <SectionLabel className="mb-2">Shared</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`} data-share-done>
            {done.pending
              ? <Callout tone="info">Submitted. It will appear in the marketplace when it is accepted.</Callout>
              : <Done>{done.who === 'public' ? 'Shared in the marketplace' : 'Link ready'}</Done>}
            {/* WHY here (owner, Q-b-private "line"): a private link is unlisted, not locked, and shows the sharer's GitHub name. */}
            {done.who === 'private' && <div className="text-xs text-fg-muted leading-relaxed">Anyone with the link can open it. It shows your GitHub name.</div>}
            <SettingRow variant="item" title={done.who === 'public' ? 'Public link' : 'Link'} description={<span className="block truncate">{plainLink(done.link)}</span>}
              control={<Button variant="secondary" size="sm" onClick={done.onCopy}>Copy link</Button>} />
            {done.who === 'public'
              ? (!done.pending && <SettingRow variant="item" title="Marketplace listing" description={installsWords(done.installs ?? null) ?? undefined} control={<Button variant="secondary" size="sm" onClick={done.onView}>View</Button>} />)
              : (done.onSave && <SettingRow variant="item" title="Save as a file" description="A file won’t update itself. Send a new one after changes." control={<Button variant="secondary" size="sm" onClick={done.onSave}>Save</Button>} />)}
          </div>
        </section>
      )}
    </Dialog>
  );
}

// ── B. Sharing in Page settings: one large row, and a page of large rows behind it ──

const G_LINK = ADD_PATHS.link;
const G_STORE = ADD_PATHS.store;
const G_SAVE = 'M12 4v12M7 11l5 5 5-5M5 20h14';
const G_PUBLISH = 'M12 16V4M7 9l5-5 5 5M5 20h14';

/** WHY an empty line, not no line: a row with one line is shorter than the large icon beside it, so the icon poked out of the row
 *  (seen in the first picture). A non-breaking space keeps the drawn row height and draws nothing visible. */
const BLANK_LINE = '\u00A0';

/** What the Sharing row and page need to know (from `usePageShare`, never sample text). */
type ShareFacts =
  | { mode: 'none' }
  | { mode: 'link' | 'public'; url: string; version: number; installs: number | null; unpublished: boolean };

/** The one row in Page settings (Destin round 4: "i think we can base this more on the other sharing/add page menus"): the SAME large
 *  nav row as the Add a page popup and "Who can get this?", in a card under the label "Sharing". Pressing it opens the Sharing page
 *  (SharingPageR2) inside this popup; when the page is not shared there is no page, it goes straight to the Share popup.
 *  WHY the second line is left out when the install count is unknown (owner, 2026-12-11): the marketplace cannot give a count yet,
 *  and the app never invents a number or a new phrase; the drawn first line stands alone. */
export function SettingsSharingR2({ share, onOpen, onShare }: { share: ShareFacts; onOpen: () => void; onShare: () => void }) {
  const mode = share.mode;
  const title = mode === 'none' ? 'Not shared' : mode === 'link' ? 'Shared with a link' : 'Public in the marketplace';
  const hint = mode === 'none' ? 'Only on this computer' : mode === 'link'
    ? <span className="block truncate">{plainLink((share as { url: string }).url)}</span> : (installsWords((share as { installs: number | null }).installs) ?? BLANK_LINE);
  return (
    <section className="flex flex-col gap-2" data-share-settings={`r2-${mode}`}>
      <SectionLabel>Sharing</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3`}>
        <SettingRow variant="nav" icon={<NavTile d={mode === 'public' ? G_STORE : G_LINK} />} title={title} description={hint}
          onClick={mode === 'none' ? onShare : onOpen} />
      </div>
    </section>
  );
}

/** The page behind that row (a page inside the popup: the Dialog's back arrow, title "Sharing"): one large nav row per thing you can do.
 *  There is NO row or button that ends sharing: the owner rejected every "stop sharing" design (2026-12-11), so the app has no way to.
 *  `onSave` is absent where a file cannot be saved (the Android app): the row is then not drawn. */
export function SharingPageR2({ share, onCopy, onSave, onShare, onView, onPublish }: {
  share: Extract<ShareFacts, { mode: 'link' | 'public' }>;
  onCopy: () => void; onSave?: () => void; onShare: () => void; onView: () => void; onPublish: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => { onCopy(); setCopied(true); setTimeout(() => setCopied(false), 1500); };
  const row = (d: string, title: string, hint: React.ReactNode, onClick: () => void) => <SettingRow key={title} variant="nav" icon={<NavTile d={d} />} title={title} description={hint} onClick={onClick} />;
  const link = plainLink(share.url);
  return (
    <div className="flex flex-col gap-2" data-share-settings={`r2-${share.mode}-page`}>
      {share.mode === 'link' ? <>
        {row(G_LINK, copied ? 'Copied' : 'Copy link', <span className="block truncate">{link}</span>, copy)}
        {onSave && row(G_SAVE, 'Save as a file', `Version ${share.version}. A file won\u2019t update itself.`, onSave)}
        {row(G_STORE, 'Share in the marketplace', 'Replaces the private link', onShare)}
      </> : <>
        {row(G_LINK, copied ? 'Copied' : 'Copy link', <span className="block truncate">{link}</span>, copy)}
        {row(G_STORE, 'View in the marketplace', installsWords(share.installs) ?? BLANK_LINE, onView)}
        {/* WHY only when the page changed: the drawing shows this row with "Your page changed since version N"; with nothing changed
            there is nothing to publish and no approved sentence for it, so the row is not drawn (reported as an undrawn state). */}
        {share.unpublished && row(G_PUBLISH, 'Publish changes', `Your page changed since version ${share.version}`, onPublish)}
      </>}
    </div>
  );
}

// ── C. Listing details ──────────────────────────────────────────────────────
/** What the listing page shows, all of it real: nothing here is sample text. A part with nothing to show (no install count, no
 *  connections, no sign-ins) is simply not drawn; the marketplace's own extras (preview picture, version notes, ratings) come only
 *  from the marketplace catalog, which does not exist yet. */
export type ListingFacts = {
  name: string; description: string; icon: PageIcon;
  /** null = the marketplace cannot say yet; the chip is not drawn (the app never invents a number). */
  installs: number | null;
  /** The page's connection lines, in the approval card's own words. */
  can: PageConnection[];
  /** Services the person must sign in to themselves. */
  needs: string[];
  /** The marketplace's own words about the page (task 22). Each is drawn ONLY when it is really known: no author means no author chip,
   *  no name for the original means no "Originally forked from" line, no handler means no button (the person's own page has none). */
  author?: string;
  forkedFrom?: string;
  onInstall?: () => void;
  onCreateOwn?: () => void;
};

const icon = (kind: React.ComponentProps<typeof CapabilityIcon>['kind']) => <span className="text-fg-dim inline-flex"><CapabilityIcon kind={kind} /></span>;

/** The approved listing page (round 2, C): the narrow name card on the LEFT (name, one chip row, description; then What this can do and
 *  Needs), the wide reading column on the RIGHT. No "Runs a program" line on the name card (owner, round 6).
 *  WHY plain rows and not the drawing's opening rows: the opened rows held sample buttons ("View", "Ask the assistant") that have nothing
 *  to do for a real page; the row's own two lines (what it does, its limit) are the whole truth, so there is nothing to open. */
export function ListingDetails({ facts, onClose, screen, layer }: { facts: ListingFacts; onClose: () => void; screen: string; layer?: 2 | 3 }) {
  const offlineInstall = useOfflineInstall(); // both buttons download the page
  const identity = (
    <DetailIdentity icon={<PageTile icon={facts.icon} />} name={facts.name}
      chips={<><NotReviewedChip />{facts.author && <AuthorBadge author={facts.author} />}{facts.installs !== null && <CountChip n={facts.installs} word="install" />}</>}
      description={facts.description}
      // WHY secondary first: the shared buttons stack bottom-up, so the drawn order (Install on top, Create your own under it) is this order reversed.
      actions={(facts.onInstall || facts.onCreateOwn) ? <DetailActions>
        {facts.onCreateOwn && <Button variant="secondary" size="lg" onClick={facts.onCreateOwn} {...offlineInstall}>Create your own</Button>}
        {facts.onInstall && <Button size="lg" onClick={facts.onInstall} {...offlineInstall}>Install</Button>}
      </DetailActions> : undefined} />
  );
  const sections = [
    ...(facts.description ? [{ id: 'does', label: 'What it does', node: <><p className="text-sm text-fg-2">{facts.description}</p>{facts.forkedFrom && <p className="text-xs text-fg-dim mt-2">Copied from: <span className="text-fg-2">{facts.forkedFrom}</span></p>}</> }] : []),
    ...(facts.can.length ? [{ id: 'can', label: 'What this can do', side: true, node: (
      <div className="flex flex-col gap-2" data-share-candoo>
        {facts.can.map((c) => { const d = describeConnection(c); return <SettingRow key={c.id} variant="item" icon={icon(c.kind === 'program' ? 'shell' : 'network')} title={d.what} description={d.limit} />; })}
      </div>) }] : []),
    ...(facts.needs.length ? [{ id: 'needs', label: 'Needs', side: true, node: (
      <div className="flex flex-col gap-2">
        {facts.needs.map((n) => <SettingRow key={n} variant="item" icon={icon('secret')} title={`Your own ${n} sign-in`} description="You add it. It never travels." />)}
      </div>) }] : []),
  ];
  return <DetailPage title="Page details" screen={screen} onClose={onClose} identity={identity} sections={sections} balanceColumns identitySide sideFirst layer={layer} />;
}

// ── D. Add a page ───────────────────────────────────────────────────────────
const glyph = (d: string) => (
  <svg className="w-5 h-5 text-fg-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const ADD_ENTRIES = [
  { id: 'create', title: 'Create a page', line: 'Describe it and the assistant builds it', d: 'M12 5v14M5 12h14' },
  { id: 'browse', title: 'Browse the marketplace', line: 'Pages other people made', d: ADD_PATHS.store },
  { id: 'private', title: 'Import a shared page', line: 'From a link or a file someone sent', d: ADD_PATHS.link },
];

/** D1: the popup with three large rows (the approved design; the small-menu design lost). Each row says what it does; the first two
 *  hand over to the app's own Create and marketplace, the third opens the paste box. */
export function AddPopupD1({ onClose, onCreate, onBrowse, onImport, screen }: { onClose: () => void; onCreate: () => void; onBrowse: () => void; onImport: () => void; screen: string }) {
  const go: Record<string, () => void> = { create: onCreate, browse: onBrowse, private: onImport };
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Add a page">
      <div className="flex flex-col gap-2">
        {ADD_ENTRIES.map((e) => (
          <SettingRow key={e.id} variant="nav" icon={<NavTile d={e.d} />} title={e.title} description={e.line} onClick={go[e.id]} />
        ))}
      </div>
    </Dialog>
  );
}

/** The paste popup, drawn as the shared one-job card (Destin round 3: "i dont like the new outer dashed box, thats an unapproved unique
 *  design element"; reference: Rename session, Connect OpenRouter): the name "Link" over the box, grey words under it, then the buttons
 *  stacked full width, filled on top. The X closes it, so no Cancel. Dropping a file on the popup works but draws nothing.
 *  `status` is the shared loading / error part for what the drawing does not show (checking the link, a link that fails). */
export function AddPaste({ onClose, screen, link, onLink, onContinue, onOpenFile, onDropFile, status, busy }: {
  onClose: () => void; screen: string; link: string; onLink: (v: string) => void; onContinue: () => void; onOpenFile: () => void;
  onDropFile: (f: File) => void; status?: React.ReactNode; busy?: boolean;
}) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Import a shared page">
      <div className="flex flex-col gap-3"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f && !busy) onDropFile(f); }}>
        <OneJobCard actions={<><Button onClick={onContinue} disabled={busy || !link.trim()}>Continue</Button><Button variant="secondary" onClick={onOpenFile} disabled={busy}>Open a file…</Button></>}>
          <div>
            <OneJobLabel htmlFor="import-link">Link</OneJobLabel>
            <TextInput id="import-link" value={link} onChange={(e) => onLink(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && link.trim() && !busy) onContinue(); }} className="w-full select-text" />
            <OneJobHint>Paste the link you were sent</OneJobHint>
          </div>
        </OneJobCard>
        {status}
      </div>
    </Dialog>
  );
}

/** What is being added, with Not reviewed once and the two lists. No program warning here: that comes at first open. Every word
 *  that was a Money sample is now from the inspected page. An empty list is not drawn (the drawing always had both; a page that
 *  asks for nothing has nothing to list). */
export function AddConfirm({ name, icon, connects, programs, onClose, onAdd, screen, status, canAdd = true, layer, extra }: {
  layer?: 2 | 3; name: string; icon?: PageIcon; connects: PageConnection[]; programs: string[]; onClose: () => void; onAdd: () => void; screen: string;
  status?: React.ReactNode; canAdd?: boolean;
  /** WHY (round 3 drawings): more labelled boxes under the two lists (suggested automations, notes for the assistant) can be shown by the
   *  design drawings in ShareDesignsR3.tsx without a copy of this popup. The real screens pass nothing, so they are unchanged. */
  extra?: React.ReactNode;
}) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} layer={layer} title={`Add ${name}`}
      footer={<div className="flex items-center justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button>{canAdd && <Button onClick={onAdd}>Add</Button>}</div>}>
      <div className="flex flex-col gap-3">
        <div className={`${CARD_LEVEL_1} p-3 flex items-center gap-3`}>
          {/* WHY the generic page glyph: an inspected page carries no icon, and the old default was the Money sample's dollar sign. */}
          <PageTile size="lg" icon={icon ?? 'page'} />
          <div className="min-w-0 flex-1 flex flex-col gap-1">
            <div className="text-base font-semibold text-fg">{name}</div>
            <div className="flex items-center gap-1.5"><NotReviewedChip /></div>
          </div>
        </div>
        {status}
        {connects.length > 0 && <LabelledBox label="Connects to"><ConnectsContent lines={connects} /></LabelledBox>}
        {programs.length > 0 && <LabelledBox label="Runs programs"><ProgramsContent plain files={programs} /></LabelledBox>}
        {extra}
      </div>
    </Dialog>
  );
}

// ── F. Update banner ────────────────────────────────────────────────────────
export type UpdateChoice = 'keep-changes' | 'replace' | 'keep-mine';

/** The banner across the top of the open page: the shared slim Callout (info), one sentence beside its buttons on one line, on every
 *  size (Destin round 3: "this alignment is fucked ... look at all that dead space"; phone: "i dont like this unique styling" —
 *  so the bottom sheet is gone). "Review update" opens a normal narrow popup (guide: at phone width a popup stays a popup).
 *  `status` is the shared loading or error part, drawn IN PLACE OF the banner while an Update is running or has failed. */
export function UpdateBannerR2({ name, changed, onLater, onUpdate, reviewOpen, onReview, onChoose, status, reviewStatus, screen }: {
  name: string; changed: boolean; onLater: () => void; onUpdate: () => void; reviewOpen: boolean; onReview: (open: boolean) => void;
  onChoose: (c: UpdateChoice) => void; status?: React.ReactNode; reviewStatus?: React.ReactNode; screen: string;
}) {
  return (
    <>
      <div className="absolute top-2 inset-x-2 z-20" data-share-update-banner>
        {status ?? (
          <Callout tone="info" compact
            actions={<><Button variant="secondary" size="sm" onClick={onLater}>Later</Button>{changed ? <Button size="sm" onClick={() => onReview(true)}>Review update</Button> : <Button size="sm" onClick={onUpdate}>Update</Button>}</>}>
            A new version of {name} is available.
          </Callout>
        )}
      </div>
      {reviewOpen && (
        <Dialog open onClose={() => onReview(false)} size="panel" screen={screen} title={`Update ${name}`}>
          <div className="flex flex-col gap-3">
            <OneJobCard actions={<>
              <Button onClick={() => onChoose('keep-changes')}>Update and keep my changes</Button>
              <Button variant="secondary" onClick={() => onChoose('replace')}>Replace with the new one</Button>
              <Button variant="secondary" onClick={() => onChoose('keep-mine')}>Keep mine</Button>
            </>}>
              <OneJobText>You changed this page since you added it.</OneJobText>
            </OneJobCard>
            {reviewStatus}
          </div>
        </Dialog>
      )}
    </>
  );
}

/** A small dot on the page's row in the side list, so an update is seen without opening the page. */
export function UpdateRailDot() {
  return <span className="shrink-0 w-2 h-2 rounded-full bg-accent" role="img" aria-label="Update available" data-rail-update />;
}
