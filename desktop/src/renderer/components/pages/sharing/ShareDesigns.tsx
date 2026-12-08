// Pages sharing, design stage (sharing deck, 2026-12-08): the drawn alternatives for each screen, built from
// SharePieces.tsx. Reachable only through the workbench switch (workbenchPagesSharing); sample data, no backend.
// When Destin picks a design, keep that one, delete the others and the switch.
import React, { useState } from 'react';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, CloseButton, Dialog, FoldRow, SectionLabel, SettingRow, TextInput } from '../../ui';
import { OneJobCard, OneJobText } from '../../ui/OneJobCard';
import { DetailPage, DetailIdentity, DetailActions } from '../../marketplace/DetailPage';
import { Chip } from '../../ui';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import {
  ConnectsContent, CopyContents, DoneBody, ForkedFrom, LabelledBox, ListingChips, NotesAsk, NotReviewedChip, PageTile,
  PreparedList, ProgramsContent, SHARE_SAMPLE, WHERE_BUTTON, WhereRows, type WhereChoice,
} from './SharePieces';

export type PublishStep = 'summary' | 'where' | 'done';

/** The state one publish design keeps while it is clicked through (pictures start it on a step). */
function usePublishFlow(initial: PublishStep) {
  const [step, setStep] = useState<PublishStep>(initial);
  const [typed, setTyped] = useState(false);
  const [where, setWhere] = useState<WhereChoice>(initial === 'done' ? 'private' : 'public');
  return { step, setStep, typed, setTyped, where, setWhere };
}

// ── Screen 1, design A: a stepped popup, like Publish theme ─────────────────
export function PublishPopup({ initial, onClose, screen }: { initial: PublishStep; onClose: () => void; screen: string }) {
  const f = usePublishFlow(initial);
  const n = f.step === 'summary' ? 1 : f.step === 'where' ? 2 : 3;
  const footer = f.step === 'summary'
    ? <div className="flex flex-col gap-2 [&>*]:w-full"><Button onClick={() => f.setStep('where')}>Continue</Button><Button variant="secondary" onClick={onClose}>Cancel</Button></div>
    : f.step === 'where'
      ? <div className="flex flex-col gap-2 [&>*]:w-full"><Button onClick={() => f.setStep('done')}>{WHERE_BUTTON[f.where]}</Button><Button variant="secondary" onClick={() => f.setStep('summary')}>Back</Button></div>
      : <div className="flex flex-col gap-2 [&>*]:w-full"><Button onClick={onClose}>Done</Button></div>;
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title={`Share ${SHARE_SAMPLE.name}`} footer={footer}>
      <div className="flex flex-col gap-3">
        <SectionLabel>{`Step ${n} of 3 · ${f.step === 'summary' ? 'Check the copy' : f.step === 'where' ? 'Choose where' : 'Shared'}`}</SectionLabel>
        {f.step === 'summary' && <>
          <div className={`${CARD_LEVEL_1} p-3`}><PreparedList /></div>
          <div className={`${CARD_LEVEL_1} p-3`}><CopyContents includeTyped={f.typed} onIncludeTyped={f.setTyped} /></div>
        </>}
        {f.step === 'where' && <div className={`${CARD_LEVEL_1} p-3`}><WhereRows value={f.where} onChange={f.setWhere} /></div>}
        {f.step === 'done' && <div className={`${CARD_LEVEL_1} p-3`}><DoneBody where={f.where} /></div>}
      </div>
    </Dialog>
  );
}

// ── Design B: cards in the page's own chat, above the message box ───────────
export function PublishChatCards({ initial }: { initial: PublishStep }) {
  const f = usePublishFlow(initial);
  // WHY folded on a phone: the chat is a short sheet there, and an open fold pushed Continue below its edge.
  const phone = useNarrowViewport();
  return (
    // WHY an inline opaque fill: the first-level card is see-through, and the chat's own words showed through it.
    <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3 max-h-full overflow-y-auto scroll-mask`} style={{ background: 'var(--panel)' }} data-share-chat>
      <div className="text-sm font-medium text-fg">Share {SHARE_SAMPLE.name}</div>
      {f.step === 'summary' && <>
        <PreparedList />
        <FoldRow title="What goes in the copy" defaultOpen={!phone}><CopyContents includeTyped={f.typed} onIncludeTyped={f.setTyped} /></FoldRow>
        <Button className="w-full" onClick={() => f.setStep('where')}>Continue</Button>
      </>}
      {f.step === 'where' && <>
        <WhereRows value={f.where} onChange={f.setWhere} />
        <div className="flex flex-col gap-2 [&>*]:w-full"><Button onClick={() => f.setStep('done')}>{WHERE_BUTTON[f.where]}</Button><Button variant="secondary" onClick={() => f.setStep('summary')}>Back</Button></div>
      </>}
      {f.step === 'done' && <DoneBody where={f.where} />}
    </div>
  );
}

// ── Design C: a side panel on the open page, everything in one scroll ───────
export function PublishSidePanel({ initial, onClose }: { initial: PublishStep; onClose: () => void }) {
  const f = usePublishFlow(initial);
  const endRef = React.useRef<HTMLDivElement>(null);
  // WHY: the "where" picture is the panel scrolled to its foot, where the choice and the button sit.
  React.useEffect(() => { if (initial === 'where') endRef.current?.scrollIntoView({ block: 'end' }); }, [initial]);
  return (
    <aside className="layer-surface absolute top-0 bottom-0 right-0 z-20 w-95 max-w-full flex flex-col select-none" data-share-panel>
      <div className="flex items-center gap-2 px-4 py-3 shrink-0">
        <h3 className="flex-1 text-base font-semibold text-fg">Share {SHARE_SAMPLE.name}</h3>
        <CloseButton onClick={onClose} label="Close sharing" />
      </div>
      <div className="scroll-mask flex-1 min-h-0 overflow-y-auto px-4 pb-4 flex flex-col gap-3">
        {f.step !== 'done' ? <>
          <LabelledBox label="Made ready for someone else"><PreparedList /></LabelledBox>
          <LabelledBox label="What goes in the copy"><CopyContents includeTyped={f.typed} onIncludeTyped={f.setTyped} /></LabelledBox>
          <section className="flex flex-col gap-2"><SectionLabel>Where to share it</SectionLabel><WhereRows value={f.where} onChange={f.setWhere} /></section>
          <Button className="w-full" onClick={() => f.setStep('done')}>{WHERE_BUTTON[f.where]}</Button>
          <div ref={endRef} />
        </> : <LabelledBox label="Shared"><DoneBody where={f.where} /></LabelledBox>}
      </div>
    </aside>
  );
}

/** The Share button that starts designs A and C, in the page's band beside its settings cog. */
export function ShareBandButton({ onClick }: { onClick?: () => void }) {
  return <Button size="sm" variant="secondary" className="shrink-0" data-share-start onClick={onClick} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>Share</Button>;
}

// ── Screen 2: a page's listing details ──────────────────────────────────────
export type ListingVariant = 'a' | 'b' | 'c';

export function ListingDetails({ variant, onClose, screen }: { variant: ListingVariant; onClose: () => void; screen: string }) {
  const actions = <DetailActions><Button variant="secondary" size="lg">Create your own</Button><Button size="lg">Install</Button></DetailActions>;
  const identity = (
    <DetailIdentity icon={<PageTile />} name={SHARE_SAMPLE.name} chips={<ListingChips />} description={SHARE_SAMPLE.description}
      actions={actions}>
      {/* C: the two boxes live inside the top card, above the buttons. */}
      {variant === 'c' && <div className="flex flex-col gap-3">
        <LabelledBox label="What it connects to"><ConnectsContent /></LabelledBox>
        <LabelledBox label="What programs it runs"><ProgramsContent /></LabelledBox>
      </div>}
    </DetailIdentity>
  );
  const about = { id: 'about', label: 'About', node: <div className="space-y-2"><p className="text-sm text-fg-2">Track bills and spending in one calm page. Set up with Plaid and a small program that reads your bill list.</p><ForkedFrom /></div> };
  const connects = { id: 'connects', label: 'What it connects to', node: <ConnectsContent />, side: variant === 'a' };
  const programs = { id: 'programs', label: 'What programs it runs', node: <ProgramsContent />, side: variant === 'a' };
  const pair = { id: 'needs', label: 'What it needs', node: (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div className={`${CARD_LEVEL_2} p-3 flex flex-col gap-2`}><div className="text-xs font-medium text-fg">Connects to</div><ConnectsContent /></div>
      <div className={`${CARD_LEVEL_2} p-3 flex flex-col gap-2`}><div className="text-xs font-medium text-fg">Runs programs</div><ProgramsContent /></div>
    </div>) };
  const sections = variant === 'a' ? [about, connects, programs]
    : variant === 'b' ? [pair, about]
    : [about];
  return <DetailPage title="Page details" screen={screen} onClose={onClose} identity={identity} sections={sections} />;
}

// ── Screen 3: installing from a private link or a file ──────────────────────
/** The ask itself: what the page is, the two permission boxes, the assistant notes. Shared by designs A and B. */
export function InstallAsk({ onClose, screen }: { onClose: () => void; screen: string }) {
  return (
    <Dialog open onClose={onClose} size="document" screen={screen} title="Add a shared page"
      footer={<div className="flex items-center justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button>Install</Button></div>}>
      <div className="flex flex-col gap-3">
        <div className={`${CARD_LEVEL_1} p-3 flex items-center gap-3`}>
          <PageTile size="lg" />
          <div className="min-w-0 flex-1 flex flex-col gap-1">
            <div className="text-base font-semibold text-fg">{SHARE_SAMPLE.name}</div>
            <div className="flex items-center gap-1.5"><NotReviewedChip /><Chip>Private link</Chip></div>
          </div>
        </div>
        <LabelledBox label="What it connects to"><ConnectsContent /></LabelledBox>
        <LabelledBox label="What programs it runs"><ProgramsContent /></LabelledBox>
        <NotesAsk />
      </div>
    </Dialog>
  );
}

/** Design A's first step: a popup with a box to paste into and an Open file button. */
export function InstallPaste({ onClose, screen }: { onClose: () => void; screen: string }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Add a shared page">
      <OneJobCard actions={<><Button>Continue</Button><Button variant="secondary">Open a file…</Button><Button variant="secondary" onClick={onClose}>Cancel</Button></>}>
        <OneJobText>Paste the link someone sent you, or open a file they saved.</OneJobText>
        <TextInput placeholder="Paste a link" defaultValue={`https://${SHARE_SAMPLE.link}`} className="w-full select-text" />
      </OneJobCard>
    </Dialog>
  );
}

/** Design B: the paste box sits in the Pages library itself, above the page cards. */
export function InstallInline() {
  return (
    <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`} data-share-inline>
      <div className="text-sm font-medium text-fg">Got a shared page?</div>
      <div className="flex flex-col sm:flex-row gap-2">
        <TextInput className="flex-1 select-text" placeholder="Paste a link" aria-label="Paste a link" />
        <div className="flex gap-2"><Button variant="secondary">Open a file…</Button><Button>Add</Button></div>
      </div>
    </div>
  );
}

/** Design C: a shared link opens the app straight to a card on the page area, the same shape as a page's own approval card. */
export function InstallTakeover() {
  return (
    <div className="scroll-mask absolute inset-0 z-20 overflow-y-auto flex items-center justify-center max-sm:items-start p-4 select-none bg-canvas" data-share-takeover>
      <div className="w-full max-w-xl bg-panel border border-edge rounded-lg p-5 sm:p-6 flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <PageTile size="lg" />
          <div className="min-w-0">
            <SectionLabel>Shared with you</SectionLabel>
            <h3 className="text-base font-semibold text-fg leading-snug">{SHARE_SAMPLE.name} <span className="font-normal text-fg-muted">by {SHARE_SAMPLE.author}</span></h3>
          </div>
        </div>
        <div className="flex items-center gap-1.5"><NotReviewedChip /><Chip>Private link</Chip></div>
        <LabelledBox label="What it connects to"><ConnectsContent /></LabelledBox>
        <LabelledBox label="What programs it runs"><ProgramsContent /></LabelledBox>
        <NotesAsk />
        <div className="flex flex-col gap-2"><Button className="w-full">Install</Button><Button variant="secondary" className="w-full">Not now</Button></div>
      </div>
    </div>
  );
}

// ── Screen 4: an update is waiting ──────────────────────────────────────────
/** The three choices when the person changed their copy; just Update when they did not. */
function UpdateActions({ changed, stacked }: { changed: boolean; stacked?: boolean }) {
  const cls = stacked ? 'flex flex-col gap-2 [&>*]:w-full' : 'contents';
  return changed
    ? <div className={cls}><Button variant="secondary" size="sm">Keep mine</Button><Button variant="secondary" size="sm">Replace with the new one</Button><Button size="sm">Update and keep my changes</Button></div>
    : <div className={cls}><Button size="sm">Update</Button></div>;
}
const updateWords = (changed: boolean) => changed
  ? `${SHARE_SAMPLE.name} has a new version, and you have changed your copy.`
  : `${SHARE_SAMPLE.name} has a new version.`;

/** Design A: a notice across the top of the open page. */
export function UpdateBanner({ changed }: { changed: boolean }) {
  return (
    <div className="absolute top-2 inset-x-2 z-20" data-share-update-banner>
      <Callout tone="info" actionsPlacement={changed ? 'below' : 'right'} actions={<UpdateActions changed={changed} />}>{updateWords(changed)}</Callout>
    </div>
  );
}

/** Design B: the choices in a popup, opened from a pill on the Library card. */
export function UpdatePopup({ changed, onClose, screen }: { changed: boolean; onClose: () => void; screen: string }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title={`Update ${SHARE_SAMPLE.name}`}>
      <OneJobCard actions={<UpdateActions changed={changed} stacked />}>
        <OneJobText>{updateWords(changed)}</OneJobText>
        {changed && <OneJobText under>Keeping your changes adds them to the new version. Replacing the page drops them.</OneJobText>}
      </OneJobCard>
    </Dialog>
  );
}

/** Design C: a card at the foot of the Pages list. */
export function UpdateSidebarCard({ changed }: { changed: boolean }) {
  return (
    <div className="px-3 pb-1" data-share-update-card>
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
        <div className="text-xs font-medium text-fg">Update for {SHARE_SAMPLE.name}</div>
        <div className="text-xs text-fg-muted leading-relaxed">{changed ? 'You have changed your copy.' : 'A new version is ready.'}</div>
        <UpdateActions changed={changed} stacked />
      </div>
    </div>
  );
}

// ── Screen 6: private sharing controls in Page settings ─────────────────────
export function SettingsSharing({ variant }: { variant: 'a' | 'b' | 'c' }) {
  // WHY: the picture is of this section, so it is scrolled into view (it sits above Automations and Delete page).
  const top = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { top.current?.scrollIntoView({ block: 'center' }); }, []);
  return <div ref={top}><SettingsSharingBody variant={variant} /></div>;
}

function SettingsSharingBody({ variant }: { variant: 'a' | 'b' | 'c' }) {
  const linkBox = <div className={`${CARD_LEVEL_2} px-3 py-2 text-xs text-fg-2 truncate select-text`}>{SHARE_SAMPLE.link}</div>;
  if (variant === 'a') {
    return (
      <section className="flex flex-col gap-2" data-share-settings="a">
        <SectionLabel>Sharing</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
          <SettingRow variant="item" title="Private link" description="Kept unlisted on your GitHub" control={<Button variant="secondary" size="sm">Copy link</Button>} />
          <SettingRow variant="item" title="Save as a file" description="Send it yourself" control={<Button variant="secondary" size="sm">Save…</Button>} />
          <div className="flex justify-end"><Button variant="danger-outline" size="sm">Stop sharing</Button></div>
        </div>
      </section>
    );
  }
  if (variant === 'b') {
    return (
      <section className="flex flex-col gap-2" data-share-settings="b">
        <SectionLabel>Sharing</SectionLabel>
        <FoldRow title="Shared with a private link" description="Only people with the link can add it" defaultOpen>
          <div className="flex flex-col gap-2">
            {linkBox}
            <div className="flex flex-wrap justify-end gap-2"><Button variant="secondary" size="sm">Copy link</Button><Button variant="secondary" size="sm">Save as a file…</Button><Button variant="danger-outline" size="sm">Stop sharing</Button></div>
          </div>
        </FoldRow>
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-2" data-share-settings="c">
      <SectionLabel>Sharing</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`}>
        <div className="flex items-center gap-2"><div className="flex-1 min-w-0">{linkBox}</div><Button size="sm">Copy link</Button></div>
        <div className="flex items-center gap-2"><Button variant="secondary" size="sm">Save as a file…</Button><div className="flex-1" /><Button variant="danger-outline" size="sm">Stop sharing</Button></div>
      </div>
    </section>
  );
}
