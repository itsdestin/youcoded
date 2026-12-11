// Pages sharing, design round 2 (2026-12-09): the owner's picks and changes from round 1, drawn again.
// WHY a new file and new design ids (`r2-…`): round 1's pictures stay valid records of what he was shown,
// so round 1's drawing file (since deleted) never changed. Same rules as round 1: sample data only, no backend, reachable
// only through the workbench switch (workbenchPagesSharing), built from the app's own parts.
//
// Rules this round (owner, 2026-12-08): the marketplace is the PRIMARY way to share and private is second;
// "Not reviewed" appears once per screen; "Create your own", never "your version"; a public page has a
// public link and no private link control.
import React, { useState } from 'react';
import {
  Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, Dialog, FoldRow, OneJobCard, OneJobHint, OneJobLabel, OneJobText, SectionLabel, SettingRow, TextInput, Toggle,
} from '../../ui';
import { DetailPage, DetailActions, DetailIdentity } from '../../marketplace/DetailPage';
import { Chip } from '../../ui';
import { CapabilityIcon } from '../../marketplace/type-icons';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import { PageGlyph } from '../page-icons';
import { CountChip } from '../../marketplace/FactChips';
import {
  ConnectsContent, ForkedFrom, LabelledBox, ListingChips, NotReviewedChip, PageTile, PreparedList, ProgramsContent, SHARE_SAMPLE,
} from './SharePieces';
import { installsWords, plainLink } from './use-page-share';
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

/** The Share popup, three steps, as drawn. Every word that was a Money sample is now a prop; the state machine (what step, what is
 *  loading, what failed) lives in `ShareFlow` (PageSharing.tsx), which passes `status` for anything the drawings do not show
 *  (the shared loading and error parts) and `body` to say whether the steps' own content or just that status is drawn. */
export function PublishPopupR2({ name, step, layer, onBack, onClose, screen, summary, onPick, done, status, statusOnly, footerBusy }: {
  name: string; step: ShareStep; layer?: 2 | 3; onBack?: () => void; onClose: () => void; screen: string;
  summary?: { changes: string[]; entriesLine: string | null; includeEntries: boolean; onIncludeEntries: (on: boolean) => void; onContinue?: () => void };
  onPick?: (who: Who) => void; done?: ShareDone;
  status?: React.ReactNode; statusOnly?: boolean; footerBusy?: boolean;
}) {
  const n = step === 'summary' ? 1 : step === 'who' ? 2 : 3;
  const stack = 'flex flex-col gap-2 [&>*]:w-full';
  // WHY the footer only on step 1 and the last: the "who" step is two rows that go on when pressed (the Add a page popup's
  // way), and its way back is the popup's own back arrow (guide "A page inside a popup"), not a button.
  const footer = footerBusy ? undefined : step === 'summary'
    ? (summary?.onContinue ? <div className={stack}><Button onClick={summary.onContinue}>Continue</Button></div> : undefined)
    : step === 'done' ? <div className={stack}><Button onClick={onClose}>Done</Button></div> : undefined;
  return (
    <Dialog open onClose={onClose} size="panel" layer={layer} screen={screen} title={`Share ${name}`}
      subtitle={`Step ${n} of 3`} onBack={step === 'who' ? onBack : undefined} footer={footer}>
      {status}
      {!statusOnly && step === 'summary' && summary && (
        // WHY this shape (Destin: "Include what I typed into the page as starter content ... very confusing"; guide "Writing
        // something others will read" + "Choosing what goes with something", reference Submit a ticket → Include with ticket):
        // a label over one card of what was done, a label over one card whose single row names the real things the switch adds.
        <div className="flex flex-col gap-4">
          <section>
            <SectionLabel className="mb-2">What the assistant did</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3`}><PreparedList lines={summary.changes} /></div>
          </section>
          {/* WHY left out with no entries: there is nothing for the switch to add, and no approved words for an empty one. */}
          {summary.entriesLine && (
            <section>
              <SectionLabel className="mb-2">Include with the page</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3`}>
                <SettingRow variant="item" title="Your entries" description={`${summary.entriesLine}. Off: the page arrives empty.`}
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
type SettingsR2Mode = 'none' | 'link' | 'public';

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
/** A small drawn picture of the Money page, standing in for the page's real preview image. */
/** `fill`: stretches to the height its column gives it; the rows spread and the chart grows, like a picture scaled to cover. */
function PagePreview({ compact, fill }: { compact?: boolean; fill?: boolean }) {
  const bars = [38, 62, 45, 80, 55, 70, 30];
  return (
    <div className={`${CARD_LEVEL_2} p-3 flex flex-col gap-3 select-none ${fill ? 'flex-1' : ''}`} role="img" aria-label="Preview of the Money page" data-share-preview>
      <div className="flex items-center gap-2 text-xs font-medium text-fg"><PageGlyph icon={SHARE_SAMPLE.icon} className="w-4 h-4 text-fg-2" />Money<span className="text-fg-muted font-normal">· this week</span></div>
      <div className={`grid gap-3 ${compact ? 'grid-cols-1' : 'grid-cols-2'} ${fill ? 'flex-1' : ''}`}>
        <div className={`flex flex-col gap-1.5 ${fill ? 'justify-between' : ''}`}>
          {[['Rent', '$1,450', 'Fri'], ['Electric', '$92', 'Sat'], ['Phone', '$45', 'Mon'], ['Water', '$38', 'Wed']].map(([a, b, c]) => (
            <div key={a} className={`flex items-center gap-2 rounded-md bg-panel border border-edge-dim px-2.5 py-1.5 text-xs text-fg-2 ${fill ? 'flex-1' : ''}`}><span className="flex-1">{a}</span><span className="text-fg-muted">{c}</span><span className="text-fg">{b}</span></div>
          ))}
        </div>
        {!compact && <div className="flex items-end gap-1.5 h-full min-h-24 rounded-md bg-panel border border-edge-dim px-3 pb-2 pt-3">
          {bars.map((h, i) => <div key={i} className="flex-1 rounded-sm bg-accent/60" style={{ height: `${h}%` }} />)}
        </div>}
      </div>
    </div>
  );
}

function AskView({ what }: { what: string }) {
  return (
    <>
      <div className="text-xs text-fg-muted leading-relaxed">{what}</div>
      <div className="flex items-center justify-end gap-2"><Button variant="secondary" size="sm">View</Button><Button size="sm">Ask the assistant</Button></div>
    </>
  );
}

const icon = (kind: React.ComponentProps<typeof CapabilityIcon>['kind']) => <span className="text-fg-dim inline-flex"><CapabilityIcon kind={kind} /></span>;

/** "What this can do" as rows that open. `open` names the one shown opened in the pictures.
 *  WHY the shared FoldRow (Destin round 3: "no hand-made boxes"): it opens inside itself, lights as one box, and — sitting inside a
 *  first-level card — takes the nested look on its own. */
function CanDoRows({ open }: { open?: 'connects' | 'runs' }) {
  return (
    <div className="flex flex-col gap-2" data-share-candoo>
      <FoldRow icon={icon('network')} title="Connects to your bank" description="Through Plaid · balances and bills only" defaultOpen={open === 'connects'}>
        <div className="flex flex-col gap-2"><AskView what="Looks up what you owe and what was paid. It cannot move money or change anything at the bank." /></div>
      </FoldRow>
      <FoldRow icon={icon('shell')} title="Runs a program" description="bills.mjs · on this computer" defaultOpen={open === 'runs'}>
        <div className="flex flex-col gap-2"><AskView what="A small program that reads your bill list. Nobody has checked it, and it can do anything you can do on this computer." /></div>
      </FoldRow>
    </div>
  );
}

function NeedsRows() {
  // A row that only opens a thing (the marketplace page's own "What's inside" rows are these).
  return <SettingRow variant="item" icon={icon('secret')} title="Your own Plaid sign-in" description="You add it. It never travels." onClick={() => {}} />;
}

const WHAT_IT_DOES = (
  <div className="space-y-2">
    <p className="text-sm text-fg-2">Track bills and spending in one calm page. It shows what is due this week, what you spent, and what is left. Add a bill by typing it in or dropping in a photo, and it can remind you each morning before anything is due.</p>
    <ForkedFrom />
  </div>
);

function WhatChanged() {
  return (
    <div className="flex flex-col gap-2.5 text-sm">
      {[['Version 4', 'Dec 1', 'A weekly summary, and bills sort by due date.'], ['Version 3', 'Nov 14', 'Faster start, fixed a wrong total.'], ['Version 2', 'Oct 30', 'Added the morning check.']].map(([v, d, t]) => (
        <div key={v} className="flex flex-col gap-0.5"><div className="text-xs font-medium text-fg">{v} <span className="text-fg-muted font-normal">· {d}</span></div><div className="text-xs text-fg-2">{t}</div></div>
      ))}
    </div>
  );
}

/** The top card, drawn the way the real Theme details popup draws its own (guide "Detail pages": "A picture of the item is a card with
 *  no label; beside it the top card and the facts stack on the right"). It sits at the head of the narrow right column, so the shared
 *  DetailActions stack its buttons full width there (filled Install on top). Name and icon, the one chip row, the description, then the
 *  buttons. No "Runs a program" line (Destin, round 6: "the 'what this can do' tab below already covers all of this"). */
function listingIdentity(plugin = false) {
  return (
    <DetailIdentity icon={<PageTile />} name={plugin ? 'Money plan' : SHARE_SAMPLE.name}
      chips={plugin ? <><Chip>Plugin</Chip><NotReviewedChip /><CountChip n={SHARE_SAMPLE.installs} word="install" /></> : <ListingChips />}
      description={SHARE_SAMPLE.description}
      actions={<DetailActions>{!plugin && <Button variant="secondary" size="lg">Create your own</Button>}<Button size="lg">Install</Button></DetailActions>} />
  );
}

export type ListingR2 = 'c1' | 'c2' | 'c3';

export function ListingDetailsR2({ variant, open, onClose, screen }: { variant: ListingR2; open: boolean; onClose: () => void; screen: string }) {
  const preview = { id: 'preview', label: '', node: <PagePreview fill /> , grow: true };
  const does = { id: 'does', label: 'What it does', node: WHAT_IT_DOES };
  const can = (side: boolean) => ({ id: 'can', label: 'What this can do', node: <CanDoRows open={open ? 'runs' : undefined} />, side });
  const needs = (side: boolean) => ({ id: 'needs', label: 'Needs', node: <NeedsRows />, side });
  const changed = (side = false) => ({ id: 'changed', label: 'What changed', node: <WhatChanged />, side });
  // WHY: on a phone the permission rows sit under the reading, so the picture of an opened row scrolls to it
  // (Dialog's body is the scroller). Desktop already shows them.
  React.useEffect(() => { if (open && window.innerWidth < 640) document.querySelector('[data-share-candoo] [aria-expanded="true"]')?.scrollIntoView({ block: 'center' }); }, [open]);
  let sections;
  if (variant === 'c1') sections = [preview, does, changed(false), can(true), needs(true)];
  else if (variant === 'c2') sections = [can(false), needs(false), preview, does, changed()];
  else {
    // WHY the marketplace's own shape (Destin round 3: "same here, weird margins"): a group label with its small count, then rows —
    // exactly ComponentsList in MarketplaceDetailOverlay. The page row opens inside itself (FoldRow), so its box sits 12px in from the
    // card edge with 8px between rows like every other nested box.
    const group = (label: string, body: React.ReactNode) => (
      <div>
        <div className="text-xs font-medium text-fg-2 mb-2">{label} <span className="text-3xs text-fg-muted font-normal ml-0.5">1</span></div>
        <div className="space-y-2">{body}</div>
      </div>
    );
    const inside = {
      id: 'inside', label: "What's inside", node: (
        <div className="space-y-3">
          {group('Page', (
            <FoldRow title={SHARE_SAMPLE.name} description={SHARE_SAMPLE.description} icon={<PageTile />} defaultOpen>
              <div className="flex flex-col gap-2">
                <PagePreview compact />
                <div className="flex flex-col gap-1.5 text-xs text-fg-2">
                  <div className="flex items-center gap-2">{icon('network')}Connects to your bank, through Plaid</div>
                  <div className="flex items-center gap-2">{icon('shell')}Runs bills.mjs on this computer</div>
                </div>
                <div className="flex items-center justify-end gap-2"><Button variant="secondary" size="sm">View</Button><Button size="sm">Ask the assistant</Button></div>
              </div>
            </FoldRow>
          ))}
          {group('Skills', <SettingRow variant="item" title="Bill reader" description="Reads a bill you drop in and adds it to Money" onClick={() => {}} />)}
          {group('Connections', <SettingRow variant="item" title="Plaid" description="Your bank, read only" onClick={() => {}} />)}
        </div>) };
    sections = [does, inside, can(true), needs(true), changed(true)];
  }
  return <DetailPage title={variant === 'c3' ? 'Plugin details' : 'Page details'} screen={screen} onClose={onClose} identity={listingIdentity(variant === 'c3')} sections={sections} balanceColumns identitySide={variant !== 'c2'} sideFirst={variant !== 'c2'} />;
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
export function AddConfirm({ name, icon, connects, programs, onClose, onAdd, screen, status, canAdd = true }: {
  name: string; icon?: PageIcon; connects: PageConnection[]; programs: string[]; onClose: () => void; onAdd: () => void; screen: string;
  status?: React.ReactNode; canAdd?: boolean;
}) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title={`Add ${name}`}
      footer={<div className="flex items-center justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button>{canAdd && <Button onClick={onAdd}>Add</Button>}</div>}>
      <div className="flex flex-col gap-3">
        <div className={`${CARD_LEVEL_1} p-3 flex items-center gap-3`}>
          <PageTile size="lg" icon={icon} />
          <div className="min-w-0 flex-1 flex flex-col gap-1">
            <div className="text-base font-semibold text-fg">{name}</div>
            <div className="flex items-center gap-1.5"><NotReviewedChip /></div>
          </div>
        </div>
        {status}
        {connects.length > 0 && <LabelledBox label="Connects to"><ConnectsContent lines={connects} /></LabelledBox>}
        {programs.length > 0 && <LabelledBox label="Runs programs"><ProgramsContent plain files={programs} /></LabelledBox>}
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
