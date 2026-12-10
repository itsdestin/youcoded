// Pages sharing, design round 2 (2026-12-09): the owner's picks and changes from round 1, drawn again.
// WHY a new file and new design ids (`r2-…`): round 1's pictures stay valid records of what he was shown,
// so nothing in ShareDesigns.tsx changes. Same rules as round 1: sample data only, no backend, reachable
// only through the workbench switch (workbenchPagesSharing), built from the app's own parts.
//
// Rules this round (owner, 2026-12-08): the marketplace is the PRIMARY way to share and private is second;
// "Not reviewed" appears once per screen; "Create your own", never "your version"; a public page has a
// public link and no private link control.
import React, { useState } from 'react';
import {
  Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, Dialog, FoldRow, Menu, MenuItem, OneJobCard, OneJobHint, OneJobLabel, OneJobText, SectionLabel, SettingRow, TextInput, Toggle,
} from '../../ui';
import { DetailPage, DetailActions, DetailIdentity } from '../../marketplace/DetailPage';
import { Chip } from '../../ui';
import { CapabilityIcon } from '../../marketplace/type-icons';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import { PageGlyph } from '../page-icons';
import { FootConfirm } from '../FootConfirm';
import { CountChip } from '../../marketplace/FactChips';
import {
  ConnectsContent, ForkedFrom, LabelledBox, ListingChips, NotReviewedChip, PageTile, PreparedList, ProgramsContent, SHARE_SAMPLE,
} from './SharePieces';

const PUBLIC_LINK = `youcoded.ai/pages/${SHARE_SAMPLE.author}/money`;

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
export type PublishR2State = 'summary' | 'who' | 'done-public' | 'done-private';
type Who = 'public' | 'private';

/** The large icon tile of the Add a page popup's rows, shared so the "Who can get this?" rows are the same rows (Destin round 3:
 *  "switch this ... to styling of add page menu"). */
function NavTile({ d }: { d: string }) {
  return <span className="inline-flex w-9 h-9 rounded-md bg-inset border border-edge-dim items-center justify-center">{glyph(d)}</span>;
}

export function PublishPopupR2({ state, onClose, screen }: { state: PublishR2State; onClose: () => void; screen: string }) {
  const [step, setStep] = useState<'summary' | 'who' | 'done'>(state === 'summary' ? 'summary' : state === 'who' ? 'who' : 'done');
  const [who, setWho] = useState<Who>(state === 'done-private' ? 'private' : 'public');
  const [typed, setTyped] = useState(false);
  const n = step === 'summary' ? 1 : step === 'who' ? 2 : 3;
  const stack = 'flex flex-col gap-2 [&>*]:w-full';
  // WHY the footer only on step 1 and the last: the "who" step is two rows that go on when pressed (the Add a page popup's
  // way), and its way back is the popup's own back arrow (guide "A page inside a popup"), not a button.
  const footer = step === 'summary'
    ? <div className={stack}><Button onClick={() => setStep('who')}>Continue</Button></div>
    : step === 'done' ? <div className={stack}><Button onClick={onClose}>Done</Button></div> : undefined;
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title={`Share ${SHARE_SAMPLE.name}`}
      subtitle={`Step ${n} of 3`} onBack={step === 'who' ? () => setStep('summary') : undefined} footer={footer}>
      {step === 'summary' && (
        // WHY this shape (Destin: "Include what I typed into the page as starter content ... very confusing"; guide "Writing
        // something others will read" + "Choosing what goes with something", reference Submit a ticket → Include with ticket):
        // a label over one card of what was done, a label over one card whose single row names the real things the switch adds.
        <div className="flex flex-col gap-4">
          <section>
            <SectionLabel className="mb-2">What the assistant did</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3`}><PreparedList /></div>
          </section>
          <section>
            <SectionLabel className="mb-2">Include with the page</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3`}>
              <SettingRow variant="item" title="Your entries" description="Your 14 bills and 3 accounts. Off: the page arrives empty."
                control={<Toggle checked={typed} onChange={setTyped} aria-label="Include your entries" />} />
            </div>
          </section>
        </div>
      )}
      {step === 'who' && (
        <div className="flex flex-col gap-2">
          <SettingRow variant="nav" icon={<NavTile d={ADD_ENTRIES[1].d} />} title="Everyone, in the marketplace" description="Anyone can find and add it"
            onClick={() => { setWho('public'); setStep('done'); }} />
          <SettingRow variant="nav" icon={<NavTile d={ADD_ENTRIES[2].d} />} title="Only people I send it to" description="A private link, or a file"
            onClick={() => { setWho('private'); setStep('done'); }} />
        </div>
      )}
      {step === 'done' && (
        <section>
          <SectionLabel className="mb-2">Shared</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`} data-share-done>
            <Done>{who === 'public' ? 'Shared in the marketplace' : 'Link ready'}</Done>
            <SettingRow variant="item" title={who === 'public' ? 'Public link' : 'Link'} description={<span className="block truncate">{who === 'public' ? PUBLIC_LINK : SHARE_SAMPLE.link}</span>}
              control={<Button variant="secondary" size="sm">Copy link</Button>} />
            {who === 'public'
              ? <SettingRow variant="item" title="Marketplace listing" description={`${SHARE_SAMPLE.installs} installs`} control={<Button variant="secondary" size="sm">View</Button>} />
              : <SettingRow variant="item" title="Save as a file" description="A file won’t update itself. Send a new one after changes." control={<Button variant="secondary" size="sm">Save</Button>} />}
          </div>
        </section>
      )}
    </Dialog>
  );
}

// ── B. Sharing in Page settings: one large row, and a page of large rows behind it ──
export type SettingsR2Mode = 'none' | 'link' | 'public';

const G_LINK = ADD_PATHS.link;
const G_STORE = ADD_PATHS.store;
const G_SAVE = 'M12 4v12M7 11l5 5 5-5M5 20h14';
const G_PUBLISH = 'M12 16V4M7 9l5-5 5 5M5 20h14';

/** The one row in Page settings (Destin round 4: "i think we can base this more on the other sharing/add page menus"): the SAME large
 *  nav row as the Add a page popup and "Who can get this?", in a card under the label "Sharing". Pressing it opens the Sharing page
 *  (SharingPageR2) inside this popup; when the page is not shared there is no page, it goes straight to the Share popup. */
export function SettingsSharingR2({ mode, onOpen }: { mode: SettingsR2Mode; onOpen: () => void }) {
  // WHY scrolled into view: the section sits above Automations and Delete page (same as round 1).
  const top = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { top.current?.scrollIntoView({ block: 'center' }); }, []);
  const [share, setShare] = useState(false);
  const title = mode === 'none' ? 'Not shared' : mode === 'link' ? 'Shared with a link' : 'Public in the marketplace';
  const hint = mode === 'none' ? 'Only on this computer' : mode === 'link'
    ? <span className="block truncate">{SHARE_SAMPLE.link}</span> : `${SHARE_SAMPLE.installs} installs`;
  return (
    <div ref={top}>
      <section className="flex flex-col gap-2" data-share-settings={`r2-${mode}`}>
        <SectionLabel>Sharing</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>
          <SettingRow variant="nav" icon={<NavTile d={mode === 'public' ? G_STORE : G_LINK} />} title={title} description={hint}
            onClick={mode === 'none' ? () => setShare(true) : onOpen} />
        </div>
      </section>
      {share && <PublishPopupR2 state="summary" onClose={() => setShare(false)} screen="pages/library/settings/share" />}
    </div>
  );
}

export type EndVariant = 'a' | 'b' | undefined;

/** The page behind that row (a page inside the popup: the Dialog's back arrow, title "Sharing"): one large nav row per thing you can do.
 *  Option A of the "ending sharing" question (round 6) adds one more such row, last, that ends it ("a row beside the thing it ends"). */
export function SharingPageR2({ mode, variant, onEnd }: { mode: Exclude<SettingsR2Mode, 'none'>; variant?: EndVariant; onEnd?: () => void }) {
  const row = (d: string, title: string, hint: string, onClick: () => void = () => {}) => <SettingRow key={title} variant="nav" icon={<NavTile d={d} />} title={title} description={hint} onClick={onClick} />;
  return (
    <div className="flex flex-col gap-2" data-share-settings={`r2-${mode}-page`}>
      {mode === 'link' ? <>
        {row(G_LINK, 'Copy link', SHARE_SAMPLE.link)}
        {row(G_SAVE, 'Save as a file', 'Version 3. A file won’t update itself.')}
        {row(G_STORE, 'Share in the marketplace', 'Replaces the private link')}
      </> : <>
        {row(G_LINK, 'Copy link', PUBLIC_LINK)}
        {row(G_STORE, 'View in the marketplace', `${SHARE_SAMPLE.installs} installs`)}
        {row(G_PUBLISH, 'Publish changes', 'Your page changed since version 4')}
      </>}
      {variant === 'a' && (mode === 'link'
        ? row(G_END, 'Turn off the link', 'New people can’t open it. Copies already added stay.', onEnd)
        : row(G_END, 'Remove from the marketplace', 'No new installs. Copies already added stay.', onEnd))}
    </div>
  );
}

const G_END = 'M6 6l12 12M18 6L6 18';

/** The destructive action. Default and option B: drawn exactly like Page settings' Delete page (same small red outlined button at the
 *  right of the foot, turning into the same "are you sure" notice); B names it for what it ends ("Turn off link" / "Remove from
 *  marketplace", never "Stop sharing"). Option A has no foot button: the row above opens the same notice here (`ending`). */
export function SharingFooterR2({ mode, asking, variant, ending, onEnding }: {
  mode: Exclude<SettingsR2Mode, 'none'>; asking?: boolean; variant?: EndVariant; ending?: boolean; onEnding?: (v: boolean) => void;
}) {
  const named = variant === 'a' || variant === 'b';
  const q = mode === 'link'
    ? <>Turn off the link to &ldquo;{SHARE_SAMPLE.name}&rdquo;? New people can&rsquo;t open it. People who already added {SHARE_SAMPLE.name} keep their copy and stop getting updates. Files you saved are not affected.</>
    : <>Remove &ldquo;{SHARE_SAMPLE.name}&rdquo; from the marketplace? No new installs. People who already added {SHARE_SAMPLE.name} keep their copy and stop getting updates.</>;
  if (variant === 'a') {
    return <FootConfirm label="" confirmLabel={mode === 'link' ? 'Turn off link' : 'Remove'} onConfirm={() => {}} asking={!!ending} onAskingChange={onEnding}>{q}</FootConfirm>;
  }
  if (named) {
    return <FootConfirm label={mode === 'link' ? 'Turn off link' : 'Remove from marketplace'} confirmLabel={mode === 'link' ? 'Turn off link' : 'Remove'} onConfirm={() => {}} defaultAsking={asking}>{q}</FootConfirm>;
  }
  return mode === 'link'
    ? <FootConfirm label="Stop sharing" confirmLabel="Stop sharing" onConfirm={() => {}} defaultAsking={asking}>Stop sharing &ldquo;{SHARE_SAMPLE.name}&rdquo;? The link stops working for everyone.</FootConfirm>
    : <FootConfirm label="Remove from marketplace" confirmLabel="Remove" onConfirm={() => {}} defaultAsking={asking}>Remove &ldquo;{SHARE_SAMPLE.name}&rdquo; from the marketplace? Copies people already added stay theirs.</FootConfirm>;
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

export type AddStep = 'menu' | 'paste' | 'confirm';

/** D1: a popup with three large rows. Choosing the third opens the one paste box, then the confirm popup. */
export function AddPopupD1({ step: initial, onClose, screen }: { step: AddStep; onClose: () => void; screen: string }) {
  const [step, setStep] = useState<AddStep>(initial);
  if (step === 'paste') return <AddPaste onClose={onClose} onContinue={() => setStep('confirm')} screen={screen} />;
  if (step === 'confirm') return <AddConfirm onClose={onClose} screen={screen} />;
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Add a page">
      <div className="flex flex-col gap-2">
        {ADD_ENTRIES.map((e) => (
          <SettingRow key={e.id} variant="nav" icon={<NavTile d={e.d} />}
            title={e.title} description={e.line} onClick={e.id === 'private' ? () => setStep('paste') : onClose} />
        ))}
      </div>
    </Dialog>
  );
}

/** D2: the same three entries as a small menu dropping from the button. `open` shows it open for the picture. */
export function AddButtonMenu({ open: startOpen, onPrivate }: { open: boolean; onPrivate?: () => void }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <Menu open={open} onOpenChange={setOpen} align="right" label="Add a page" className="min-w-64"
      trigger={<Button variant="primary" size="sm" onClick={() => setOpen(!open)} className="shrink-0">Add a page</Button>}>
      {ADD_ENTRIES.map((e) => (
        <MenuItem key={e.id} hint={e.line} onSelect={e.id === 'private' ? (onPrivate ?? (() => {})) : () => {}}>{e.title}</MenuItem>
      ))}
    </Menu>
  );
}

/** The paste popup, drawn as the shared one-job card (Destin round 3: "i dont like the new outer dashed box, thats an unapproved unique
 *  design element"; reference: Rename session, Connect OpenRouter): the name "Link" over the box, grey words under it, then the buttons
 *  stacked full width, filled on top. The ✕ closes it, so no Cancel. Dropping a file on the popup still works but draws nothing. */
export function AddPaste({ onClose, onContinue, screen }: { onClose: () => void; onContinue?: () => void; screen: string }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Import a shared page">
      <div onDragOver={(e) => e.preventDefault()} onDrop={(e) => e.preventDefault()}>
        <OneJobCard actions={<><Button onClick={onContinue}>Continue</Button><Button variant="secondary">Open a file…</Button></>}>
          <div>
            <OneJobLabel htmlFor="import-link">Link</OneJobLabel>
            <TextInput id="import-link" defaultValue={`https://${SHARE_SAMPLE.link}`} className="w-full select-text" />
            <OneJobHint>Paste the link you were sent</OneJobHint>
          </div>
        </OneJobCard>
      </div>
    </Dialog>
  );
}

/** What is being added, with Not reviewed once and the two lists. No program warning here: that comes at first open. */
export function AddConfirm({ onClose, screen }: { onClose: () => void; screen: string }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title={`Add ${SHARE_SAMPLE.name}`}
      footer={<div className="flex items-center justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button>Add</Button></div>}>
      <div className="flex flex-col gap-3">
        <div className={`${CARD_LEVEL_1} p-3 flex items-center gap-3`}>
          <PageTile size="lg" />
          <div className="min-w-0 flex-1 flex flex-col gap-1">
            <div className="text-base font-semibold text-fg">{SHARE_SAMPLE.name}</div>
            <div className="flex items-center gap-1.5"><NotReviewedChip /></div>
          </div>
        </div>
        <LabelledBox label="Connects to"><ConnectsContent /></LabelledBox>
        <LabelledBox label="Runs programs"><ProgramsContent plain /></LabelledBox>
      </div>
    </Dialog>
  );
}

// ── F. Update banner ────────────────────────────────────────────────────────
export type UpdateR2State = 'plain' | 'changed' | 'review' | 'dot';

/** The banner across the top of the open page: the shared slim Callout (info), one sentence beside its buttons on one line, on every
 *  size (Destin round 3: "this alignment is fucked ... look at all that dead space"; phone: "i dont like this unique styling" —
 *  so the bottom sheet is gone). "Review update" opens a normal narrow popup (guide: at phone width a popup stays a popup). */
export function UpdateBannerR2({ state, reviewOpen, onReview }: { state: UpdateR2State; reviewOpen: boolean; onReview: (open: boolean) => void }) {
  if (state === 'dot') return null;
  const changed = state !== 'plain';
  return (
    <>
      <div className="absolute top-2 inset-x-2 z-20" data-share-update-banner>
        <Callout tone="info" compact
          actions={<><Button variant="secondary" size="sm">Later</Button>{changed ? <Button size="sm" onClick={() => onReview(true)}>Review update</Button> : <Button size="sm">Update</Button>}</>}>
          A new version of {SHARE_SAMPLE.name} is available.
        </Callout>
      </div>
      {reviewOpen && (
        <Dialog open onClose={() => onReview(false)} size="panel" screen="pages/page/page-money/update-review" title={`Update ${SHARE_SAMPLE.name}`}>
          <OneJobCard actions={<>
            <Button>Update and keep my changes</Button>
            <Button variant="secondary">Replace with the new one</Button>
            <Button variant="secondary" onClick={() => onReview(false)}>Keep mine</Button>
          </>}>
            <OneJobText>You changed this page since you added it.</OneJobText>
          </OneJobCard>
        </Dialog>
      )}
    </>
  );
}

/** A small dot on the page's row in the side list, so an update is seen without opening the page. */
export function UpdateRailDot() {
  return <span className="shrink-0 w-2 h-2 rounded-full bg-accent" role="img" aria-label="Update available" data-rail-update />;
}
