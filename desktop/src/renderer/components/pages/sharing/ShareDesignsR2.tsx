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
  Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, ConsentRow, Dialog, FoldRow, Menu, MenuItem, SectionLabel, SettingRow, TextInput,
} from '../../ui';
import { Scrim } from '../../overlays/Overlay';
import { RadioGroup } from '../../ui/Radio';
import { DetailPage, DetailActions } from '../../marketplace/DetailPage';
import { Chip } from '../../ui';
import { CapabilityIcon } from '../../marketplace/type-icons';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import { PageGlyph } from '../page-icons';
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

/** A link in its own box with Copy beside it (one line). */
function LinkLine({ link }: { link: string }) {
  return (
    <div className="flex items-center gap-2">
      <div className={`${CARD_LEVEL_2} flex-1 min-w-0 px-3 py-2 text-xs text-fg-2 truncate select-text`}>{link}</div>
      <Button variant="secondary" size="sm" className="shrink-0">Copy</Button>
    </div>
  );
}

// ── A. Publish popup: three steps ───────────────────────────────────────────
export type PublishR2State = 'summary' | 'who' | 'done-public' | 'done-private';
type Who = 'public' | 'private';

export function PublishPopupR2({ state, onClose, screen }: { state: PublishR2State; onClose: () => void; screen: string }) {
  const [step, setStep] = useState<'summary' | 'who' | 'done'>(state === 'summary' ? 'summary' : state === 'who' ? 'who' : 'done');
  const [who, setWho] = useState<Who>(state === 'done-private' ? 'private' : 'public');
  const [typed, setTyped] = useState(false);
  const n = step === 'summary' ? 1 : step === 'who' ? 2 : 3;
  const label = step === 'summary' ? 'What will be shared' : step === 'who' ? 'Who can get this?' : 'Shared';
  const stack = 'flex flex-col gap-2 [&>*]:w-full';
  const footer = step === 'summary'
    ? <div className={stack}><Button onClick={() => setStep('who')}>Continue</Button><Button variant="secondary" onClick={onClose}>Cancel</Button></div>
    : step === 'who'
      ? <div className={stack}><Button onClick={() => setStep('done')}>{who === 'public' ? 'Share' : 'Create link'}</Button><Button variant="secondary" onClick={() => setStep('summary')}>Back</Button></div>
      : <div className={stack}><Button onClick={onClose}>Done</Button></div>;
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title={`Share ${SHARE_SAMPLE.name}`} footer={footer}>
      <div className="flex flex-col gap-3">
        <SectionLabel>{`Step ${n} of 3 · ${label}`}</SectionLabel>
        {step === 'summary' && <>
          <div className={`${CARD_LEVEL_1} p-3`}><PreparedList /></div>
          <ConsentRow checked={typed} onChange={setTyped}>Include what I typed into the page as starter content</ConsentRow>
        </>}
        {step === 'who' && (
          <RadioGroup options={['public', 'private']} value={who} onChange={(v) => setWho(v as Who)} aria-label="Who can get this">
            <div className="flex flex-col gap-2">
              <SettingRow variant="item" title="Everyone, in the marketplace" selected={who === 'public'} onSelect={() => setWho('public')} radioTabIndex={who === 'public' ? 0 : -1} />
              <SettingRow variant="item" title="Only people I send it to" selected={who === 'private'} onSelect={() => setWho('private')} radioTabIndex={who === 'private' ? 0 : -1} />
            </div>
          </RadioGroup>
        )}
        {step === 'done' && (
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`} data-share-done>
            <Done>{who === 'public' ? 'Shared in the marketplace' : 'Link ready'}</Done>
            <LinkLine link={who === 'public' ? PUBLIC_LINK : SHARE_SAMPLE.link} />
            {who === 'public'
              ? <Button variant="secondary" className="w-full">View in marketplace</Button>
              : <div className="flex flex-col gap-1.5">
                  <Button variant="secondary" className="w-full">Save as a file</Button>
                  <div className="text-xs text-fg-muted leading-relaxed">A file won&rsquo;t update itself. Send a new one after changes.</div>
                </div>}
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ── B. Sharing in Page settings: one fold-out row, three states ─────────────
export type SettingsR2Mode = 'none' | 'link' | 'public';

export function SettingsSharingR2({ mode, open }: { mode: SettingsR2Mode; open: boolean }) {
  // WHY scrolled into view: the section sits above Automations and Delete page (same as round 1).
  const top = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { top.current?.scrollIntoView({ block: 'center' }); }, []);
  const title = mode === 'none' ? 'Not shared' : mode === 'link' ? 'Shared with a link' : 'Public in the marketplace';
  // One line per control: a text on the left, its button on the right.
  const line = 'flex items-center gap-2 min-h-8';
  return (
    <div ref={top}>
      <section className="flex flex-col gap-2" data-share-settings={`r2-${mode}`}>
        <SectionLabel>Sharing</SectionLabel>
        <FoldRow title={title} defaultOpen={open}>
          <div className="flex flex-col gap-2">
            {mode === 'none' && <div className={line}><div className="flex-1" /><Button size="sm">Share…</Button></div>}
            {mode === 'link' && <>
              <LinkLine link={SHARE_SAMPLE.link} />
              <div className={line}><span className="flex-1 text-xs text-fg-2">Save as a file<span className="text-fg-muted"> · version 3</span></span><Button variant="secondary" size="sm">Save…</Button></div>
              <div className={`${line} justify-end`}><Button variant="secondary" size="sm">Make public</Button><Button variant="danger-outline" size="sm">Stop sharing</Button></div>
            </>}
            {mode === 'public' && <>
              <LinkLine link={PUBLIC_LINK} />
              <div className={line}><span className="flex-1 text-xs text-fg-2">Listed in the marketplace</span><Button variant="secondary" size="sm">View in marketplace</Button></div>
              <div className={`${line} justify-end`}><Button variant="secondary" size="sm">Publish changes</Button><Button variant="danger-outline" size="sm">Remove from marketplace</Button></div>
            </>}
          </div>
        </FoldRow>
      </section>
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

/** A row that opens in place to show more and offer the two ways to look closer. Same fold-out as FoldRow, one level
 *  down so it sits inside a card. Skills' own pages open sub-parts from rows like this (MarketplaceDetailOverlay). */
function OpenRow({ icon, title, hint, open, children }: { icon?: React.ReactNode; title: string; hint?: string; open?: boolean; children?: React.ReactNode }) {
  const [o, setO] = useState(!!open);
  return (
    <div className={`${CARD_LEVEL_2} stepped-hover has-[>button:hover]:bg-inset`} data-share-open-row={o ? 'open' : 'closed'}>
      <SettingRow variant="item" header icon={icon} title={title} description={hint} onClick={() => setO(!o)} expanded={o} />
      {o && <div className="px-3 pt-1 pb-3 flex flex-col gap-2.5">{children}</div>}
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

/** "What this can do" as rows that open. `open` names the one shown opened in the pictures. */
function CanDoRows({ open }: { open?: 'connects' | 'runs' }) {
  return (
    <div className="flex flex-col gap-2" data-share-candoo>
      <OpenRow icon={icon('network')} title="Connects to your bank" hint="Through Plaid · balances and bills only" open={open === 'connects'}>
        <AskView what="Looks up what you owe and what was paid. It cannot move money or change anything at the bank." />
      </OpenRow>
      <OpenRow icon={icon('shell')} title="Runs a program" hint="bills.mjs · on this computer" open={open === 'runs'}>
        <AskView what="A small program that reads your bill list. Nobody has checked it, and it can do anything you can do on this computer." />
      </OpenRow>
    </div>
  );
}

function NeedsRows() {
  return <OpenRow icon={icon('secret')} title="Your own Plaid sign-in" hint="You add it. It never travels." />;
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

/** The top card both designs share, drawn compact (Destin, round 3: the old card was ~310px with its right half and the
 *  band beside the buttons empty — "dead space"). One header block: icon, name with the chips on the SAME line, the
 *  description and "Runs a program" right under, and the buttons at the top right centred on the header. On a phone the
 *  chips wrap under the name and the buttons stack full width below.
 *  WHY a local card instead of DetailIdentity: its layouts all give the buttons a row of their own or push chips under the
 *  name; changing it would change the real marketplace pages. */
function listingIdentity(plugin = false) {
  return <CompactListingCard plugin={plugin} />;
}

function CompactListingCard({ plugin }: { plugin: boolean }) {
  const phone = useNarrowViewport();
  const name = <div className="text-lg font-semibold text-fg leading-tight min-w-0 break-words">{plugin ? 'Money plan' : SHARE_SAMPLE.name}</div>;
  const chips = plugin ? <><Chip>Plugin</Chip><NotReviewedChip /><CountChip n={SHARE_SAMPLE.installs} word="install" /></> : <ListingChips />;
  const buttons = (
    <DetailActions>{!plugin && <Button variant="secondary" size="lg">Create your own</Button>}<Button size="lg">Install</Button></DetailActions>
  );
  return (
    <div className={`${CARD_LEVEL_1} p-4 flex flex-col gap-3`} data-detail-identity>
      <div className="flex items-center gap-3">
        <PageTile />
        <div className="min-w-0 flex-1 flex flex-col gap-1">
          {phone ? (
            <>{name}<div className="flex flex-wrap items-center gap-2">{chips}</div></>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">{name}{chips}</div>
          )}
          <p className="text-sm text-fg-2">{SHARE_SAMPLE.description}</p>
          <div className="flex items-center gap-2 text-xs text-fg-2">{icon('shell')}Runs a program</div>
        </div>
        {!phone && <div className="shrink-0">{buttons}</div>}
      </div>
      {phone && buttons}
    </div>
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
  React.useEffect(() => { if (open && window.innerWidth < 640) document.querySelector('[data-share-open-row="open"]')?.scrollIntoView({ block: 'center' }); }, [open]);
  let sections;
  if (variant === 'c1') sections = [preview, does, can(true), needs(true), changed(true)];
  else if (variant === 'c2') sections = [can(false), needs(false), preview, does, changed()];
  else {
    const inside = {
      id: 'inside', label: "What's inside", node: (
        <div className="space-y-3">
          <div>
            <div className="text-xs font-medium text-fg-2 mb-2">Page <span className="text-3xs text-fg-muted font-normal ml-0.5">1</span></div>
            <OpenRow icon={<PageTile />} title={SHARE_SAMPLE.name} hint={SHARE_SAMPLE.description} open>
              <PagePreview compact />
              <div className="flex flex-col gap-1.5 text-xs text-fg-2">
                <div className="flex items-center gap-2">{icon('network')}Connects to your bank, through Plaid</div>
                <div className="flex items-center gap-2">{icon('shell')}Runs bills.mjs on this computer</div>
              </div>
              <div className="flex items-center justify-end gap-2"><Button variant="secondary" size="sm">View</Button><Button size="sm">Ask the assistant</Button></div>
            </OpenRow>
          </div>
          <div>
            <div className="text-xs font-medium text-fg-2 mb-2">Skills <span className="text-3xs text-fg-muted font-normal ml-0.5">1</span></div>
            <SettingRow variant="item" title="Bill reader" description="Reads a bill you drop in and adds it to Money" onClick={() => {}} />
          </div>
          <div>
            <div className="text-xs font-medium text-fg-2 mb-2">Connections <span className="text-3xs text-fg-muted font-normal ml-0.5">1</span></div>
            <SettingRow variant="item" title="Plaid" description="Your bank, read only" onClick={() => {}} />
          </div>
        </div>) };
    sections = [does, inside, can(true), needs(true), changed(true)];
  }
  return <DetailPage title={variant === 'c3' ? 'Plugin details' : 'Page details'} screen={screen} onClose={onClose} identity={listingIdentity(variant === 'c3')} sections={sections} balanceColumns />;
}

// ── D. Add a page ───────────────────────────────────────────────────────────
const glyph = (d: string) => (
  <svg className="w-5 h-5 text-fg-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const ADD_ENTRIES = [
  { id: 'create', title: 'Create a page', line: 'Describe it and the assistant builds it', d: 'M12 5v14M5 12h14' },
  { id: 'browse', title: 'Browse the marketplace', line: 'Pages other people made', d: 'M4 9l1-5h14l1 5M4 9v10h16V9M4 9h16' },
  { id: 'private', title: 'Import a shared page', line: 'From a link or a file someone sent', d: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1' },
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
          <SettingRow key={e.id} variant="nav" icon={<span className="inline-flex w-9 h-9 rounded-md bg-inset border border-edge-dim items-center justify-center">{glyph(e.d)}</span>}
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

/** The one box for a pasted link or a dropped file, with Open a file… below it. */
export function AddPaste({ onClose, onContinue, screen }: { onClose: () => void; onContinue?: () => void; screen: string }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Import a shared page"
      footer={<div className="flex flex-col gap-2 [&>*]:w-full"><Button onClick={onContinue}>Continue</Button><Button variant="secondary">Open a file…</Button><Button variant="secondary" onClick={onClose}>Cancel</Button></div>}>
      <div className="flex flex-col gap-2">
        <div className="rounded-lg border-2 border-dashed border-edge p-4 flex flex-col gap-3 items-stretch" data-share-dropbox>
          <TextInput placeholder="Paste a link, or drop a file here" defaultValue={`https://${SHARE_SAMPLE.link}`} aria-label="Link or file" className="w-full select-text" />
        </div>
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
export type UpdateR2State = 'plain' | 'changed' | 'sheet' | 'dot';

function ChangedChoices({ stacked }: { stacked?: boolean }) {
  const cls = stacked ? 'flex flex-col gap-2 [&>*]:w-full' : 'contents';
  return <div className={cls}><Button size="sm">Update and keep my changes</Button><Button variant="secondary" size="sm">Replace with the new one</Button><Button variant="secondary" size="sm">Keep mine</Button></div>;
}

/** The banner across the top of the open page. On a phone it is one line that opens a bottom sheet. */
export function UpdateBannerR2({ state }: { state: UpdateR2State }) {
  const phone = useNarrowViewport();
  const changed = state !== 'plain';
  const [sheet, setSheet] = useState(state === 'sheet');
  if (state === 'dot') return null;
  if (phone) {
    return (
      <>
        <div className="absolute top-2 inset-x-2 z-20" data-share-update-banner>
          <Callout tone="info" actions={<Button size="sm" variant="secondary" onClick={() => setSheet(true)}>Review</Button>}>Update available</Callout>
        </div>
        {sheet && (
          // WHY drawn by hand: the app has no bottom sheet yet (its popups are centred cards), so this is the one new part.
          // (the dimming itself is the app's own Scrim)
          <Scrim layer={2} className="flex items-end" >
            <div className="layer-surface w-full rounded-t-2xl p-4 pb-5 flex flex-col gap-3">
              <div className="mx-auto w-9 h-1 rounded-full bg-edge" aria-hidden="true" />
              <div className="text-sm font-medium text-fg">A new version is available</div>
              {changed ? <ChangedChoices stacked /> : <Button className="w-full">Update</Button>}
              <Button variant="ghost" className="w-full" onClick={() => setSheet(false)}>Later</Button>
            </div>
          </Scrim>
        )}
      </>
    );
  }
  return (
    <div className="absolute top-2 inset-x-2 z-20" data-share-update-banner>
      <Callout tone="info" actionsPlacement={changed ? 'below' : 'right'}
        actions={changed
          ? <><Button variant="secondary" size="sm">Later</Button><Button variant="secondary" size="sm">Keep mine</Button><Button variant="secondary" size="sm">Replace with the new one</Button><Button size="sm">Update and keep my changes</Button></>
          : <><Button variant="secondary" size="sm">Later</Button><Button size="sm">Update</Button></>}>
        A new version is available
      </Callout>
    </div>
  );
}

/** A small dot on the page's row in the side list, so an update is seen without opening the page. */
export function UpdateRailDot() {
  return <span className="shrink-0 w-2 h-2 rounded-full bg-accent" role="img" aria-label="Update available" data-rail-update />;
}
