// Pages sharing, design stage (pages-finish sharing deck, 2026-12-08): the PARTS every drawn design is
// built from. Sample data only; nothing here calls a backend, and the designs that use it are reachable
// only through the workbench switch `?pagesSharing=` (workbench-mode.ts → workbenchPagesSharing).
//
// WHY shared parts: the deck asks Destin to choose LAYOUT, placement and path, not wording. Every design
// of a screen therefore draws the same words from here, in the app's own components (Chip, SettingRow,
// Callout, CARD_LEVEL_1/2, the marketplace's trust badges and capability icons), so the pictures differ
// only where he is choosing.
import React from 'react';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, Chip, SectionLabel, SettingRow, Toggle } from '../../ui';
import { RadioGroup } from '../../ui/Radio';
import { ShieldIcon, AuthorBadge } from '../../marketplace/TrustBadges';
import { CapabilityIcon } from '../../marketplace/type-icons';
import { CountChip } from '../../marketplace/FactChips';
import { PageGlyph } from '../page-icons';

/** The practice page being shared: the Money sample (it has a program, a sign-in and an automation, which is
 *  what the prepare step has to deal with). */
export const SHARE_SAMPLE = {
  name: 'Money',
  icon: 'money' as const,
  description: 'Bills, spending and what is due this week.',
  author: 'destin',
  forkedFrom: 'Budget basics',
  installs: 128,
  link: 'github.com/destin/pages/money-4f2a9c',
};

/** "Not reviewed" replaces "Not checked" (Destin's decision 2026-12-08). The shield is the marketplace's own. */
export function NotReviewedChip() {
  return (
    <Chip title="Nobody at YouCoded has reviewed this page.">
      <span className="inline-flex text-fg-muted"><ShieldIcon status="unchecked" size={12} /></span>
      Not reviewed
    </Chip>
  );
}

export function PageTile({ size = 'md' }: { size?: 'md' | 'lg' }) {
  return (
    <span aria-hidden="true" className={`shrink-0 ${size === 'lg' ? 'w-10 h-10' : 'w-9 h-9'} rounded-md bg-inset border border-edge-dim flex items-center justify-center text-fg-2`}>
      <PageGlyph icon={SHARE_SAMPLE.icon} className="w-5 h-5" />
    </span>
  );
}

function Tick() {
  return (
    <svg className="w-3.5 h-3.5 shrink-0 mt-0.5 text-fg-dim" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 13 4 4 10-11" />
    </svg>
  );
}

function Line({ children }: { children: React.ReactNode }) {
  return <div className="flex items-start gap-2 text-xs text-fg-2 leading-relaxed"><Tick />{children}</div>;
}

/** What the assistant did to make a copy for someone who is not you. */
export function PreparedList() {
  return (
    <div className="flex flex-col gap-1.5" data-share-prepared>
      <Line>Took out your personal details: account names and balances</Line>
      <Line>Included the program and its template: 2 files</Line>
      <Line>Wrote setup steps for their assistant</Line>
    </div>
  );
}

/** What goes in the copy. The typed-in information is a switch that starts OFF (Destin: it does not go unless ticked). */
export function CopyContents({ includeTyped, onIncludeTyped }: { includeTyped: boolean; onIncludeTyped: (v: boolean) => void }) {
  return (
    <div className="flex flex-col gap-2" data-share-contents>
      <div className={`${CARD_LEVEL_2} px-3 py-1 flex flex-col`}>
        <SettingRow header variant="item" title="The page and its program" description="4 files, with sample bills in place of yours" />
        <SettingRow header variant="item" title="Automation: Morning check" description="Sent as a suggestion, switched off" />
      </div>
      <SettingRow variant="item" title="Bills you typed in" description="14 entries. Left out unless you switch this on."
        control={<Toggle checked={includeTyped} onChange={onIncludeTyped} aria-label="Include the bills you typed in" />} />
      <div className="text-xs text-fg-muted leading-relaxed">Keys, sign-ins and permission answers never go.</div>
    </div>
  );
}

export type WhereChoice = 'public' | 'private' | 'file';

const WHERE: Array<{ id: WhereChoice; title: string; description: string }> = [
  { id: 'public', title: 'Public', description: 'Listed in the marketplace for anyone. Shown as Not reviewed.' },
  { id: 'private', title: 'Private link', description: 'Kept unlisted on your GitHub. Only people you give the link to can add it.' },
  { id: 'file', title: 'Save as a file', description: 'Send it yourself. Nothing is uploaded.' },
];

export function WhereRows({ value, onChange }: { value: WhereChoice; onChange: (v: WhereChoice) => void }) {
  return (
    <RadioGroup options={WHERE.map((w) => w.id)} value={value} onChange={(v) => onChange(v as WhereChoice)} aria-label="Where to share">
      <div className="flex flex-col gap-2">
      {WHERE.map((w) => (
        <SettingRow key={w.id} variant="item" title={w.title} description={w.description}
          selected={value === w.id} onSelect={() => onChange(w.id)} radioTabIndex={value === w.id ? 0 : -1} />
      ))}
      </div>
    </RadioGroup>
  );
}

export const WHERE_BUTTON: Record<WhereChoice, string> = { public: 'Share publicly', private: 'Create private link', file: 'Save file' };

/** The finished state: what happened, and the link when there is one. */
export function DoneBody({ where, onCopy }: { where: WhereChoice; onCopy?: () => void }) {
  const title = where === 'public' ? 'Shared publicly' : where === 'private' ? 'Shared privately' : 'Saved as a file';
  return (
    <div className="flex flex-col gap-3" data-share-done>
      <div className="flex items-center gap-2 text-sm font-medium text-fg"><Tick />{title}</div>
      {where === 'private' && (
        <div className="flex items-center gap-2">
          <div className={`${CARD_LEVEL_2} flex-1 min-w-0 px-3 py-2 text-xs text-fg-2 truncate select-text`}>{SHARE_SAMPLE.link}</div>
          <Button variant="secondary" size="sm" onClick={onCopy}>Copy link</Button>
        </div>
      )}
      {where === 'public' && <div className="text-xs text-fg-muted leading-relaxed">It appears in the marketplace once it is listed.</div>}
      {where === 'file' && <div className="text-xs text-fg-muted leading-relaxed">Money.youcoded-page, in your Downloads folder.</div>}
      <div className="text-xs text-fg-muted leading-relaxed">{where === 'file' ? 'Anyone you send it to can open it in YouCoded.' : 'Copy the link again, or stop sharing, in Page settings.'}</div>
    </div>
  );
}

// ── What a shared page asks for: two separate boxes (Destin's decision) ──────

/** The box for what the page connects to. Contents only: the caller draws the label and card. */
export function ConnectsContent() {
  return (
    <div className="flex flex-col gap-2 text-sm" data-share-connects>
      <div className="flex items-start gap-2"><span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind="network" /></span>
        <span className="text-fg-2">Your bank, through Plaid<span className="text-fg-dim"> · looks up balances and bills only</span></span></div>
      <div className="flex items-start gap-2"><span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind="secret" /></span>
        <span className="text-fg-2">Needs your own Plaid sign-in<span className="text-fg-dim"> · you add it, it never travels</span></span></div>
    </div>
  );
}

/** The box for what programs it runs. The warning is the plain one the brief asks for. */
export function ProgramsContent({ plain }: { plain?: boolean } = {}) {
  return (
    <div className="flex flex-col gap-2 text-sm" data-share-programs>
      <div className="flex items-start gap-2"><span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind="shell" /></span>
        <span className="text-fg-2">bills.mjs<span className="text-fg-dim"> · runs on this computer</span></span></div>
      {/* WHY `plain` (design round 2): the add popup and the listing already say "Not reviewed" once, and the owner
          wants no second program warning there; the warning lives at first open instead. */}
      {!plain && <Callout tone="warning">Nobody has reviewed this program. It can do whatever you can do on this computer.</Callout>}
    </div>
  );
}

/** A labelled card, for a place that is not DetailPage (which draws its own). */
export function LabelledBox({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <SectionLabel>{label}</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3`}>{children}</div>
    </section>
  );
}

/** The page.md assistant notes ask: Allow / Don't use. */
export function NotesAsk() {
  return (
    <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`} data-share-notes>
      <div className="text-sm font-medium text-fg">Notes for your assistant</div>
      <div className="text-xs text-fg-2 leading-relaxed">This page comes with notes that tell your assistant how it works (page.md). They shape what it does when you chat about the page.</div>
      <div className="flex items-center justify-end gap-2">
        <Button variant="secondary" size="sm">Don&rsquo;t use</Button>
        <Button variant="primary" size="sm">Allow</Button>
      </div>
    </div>
  );
}

/** The chips on a listing's top card. */
export function ListingChips({ priv }: { priv?: boolean }) {
  return (
    <>
      <NotReviewedChip />
      <AuthorBadge author={SHARE_SAMPLE.author} />
      {priv ? <Chip>Private link</Chip> : <CountChip n={SHARE_SAMPLE.installs} word="install" />}
    </>
  );
}

/** "Originally forked from" (Destin: "Create your own", never "your version"). */
export function ForkedFrom() {
  return <div className="text-xs text-fg-muted" data-share-forked>Originally forked from: <span className="text-fg-2">{SHARE_SAMPLE.forkedFrom}</span></div>;
}
