// Pages sharing, design stage (pages-finish sharing deck, 2026-12-08): the PARTS every drawn design is
// built from. Sample data only; nothing here calls a backend, and the designs that use it are reachable
// only through the workbench switch `?pagesSharing=` (workbench-mode.ts → workbenchPagesSharing).
//
// WHY shared parts: the deck asks Destin to choose LAYOUT, placement and path, not wording. Every design
// of a screen therefore draws the same words from here, in the app's own components (Chip, SettingRow,
// Callout, CARD_LEVEL_1/2, the marketplace's trust badges and capability icons), so the pictures differ
// only where he is choosing.
import React from 'react';
import { CARD_LEVEL_1, Callout, Chip, SectionLabel } from '../../ui';
import { ShieldIcon, AuthorBadge } from '../../marketplace/TrustBadges';
import { CapabilityIcon } from '../../marketplace/type-icons';
import { CountChip } from '../../marketplace/FactChips';
import { PageGlyph } from '../page-icons';
import type { PageIcon, PageConnection } from '../../../../shared/pages-types';
import { describeConnection } from '../page-connections';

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

export function PageTile({ size = 'md', icon = SHARE_SAMPLE.icon }: { size?: 'md' | 'lg'; icon?: PageIcon }) {
  return (
    <span aria-hidden="true" className={`shrink-0 ${size === 'lg' ? 'w-10 h-10' : 'w-9 h-9'} rounded-md bg-inset border border-edge-dim flex items-center justify-center text-fg-2`}>
      <PageGlyph icon={icon} className="w-5 h-5" />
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
export function PreparedList({ lines }: { lines: string[] }) {
  return (
    <div className="flex flex-col gap-1.5" data-share-prepared>
      {lines.map((l) => <Line key={l}>{l}</Line>)}
    </div>
  );
}

// ── What a shared page asks for: two separate boxes (Destin's decision) ──────

/** The service a connection needs the person's own sign-in for, or null when it needs none. */
export function signInName(c: PageConnection): string | null {
  if (c.kind === 'key' || c.kind === 'device') return c.service;
  if (c.kind === 'plaid') return 'Plaid';
  return null;
}

/** The box for what the page connects to. Contents only: the caller draws the label and card.
 *  WHY the words come from `describeConnection` (the approval card's own sentences): a page the person is about to add is described
 *  in exactly the words its first-open card will use, so the two never disagree. The drawing's second line ("Needs your own ... sign-in
 *  · you add it, it never travels") is drawn for each line that takes a key. */
export function ConnectsContent({ lines }: { lines: PageConnection[] }) {
  return (
    <div className="flex flex-col gap-2 text-sm" data-share-connects>
      {lines.map((c) => {
        const d = describeConnection(c);
        const who = signInName(c);
        return (
          <React.Fragment key={c.id}>
            <div className="flex items-start gap-2"><span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind="network" /></span>
              <span className="text-fg-2">{d.what}<span className="text-fg-dim"> · {d.limit}</span></span></div>
            {who && <div className="flex items-start gap-2"><span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind="secret" /></span>
              <span className="text-fg-2">Needs your own {who} sign-in<span className="text-fg-dim"> · you add it, it never travels</span></span></div>}
          </React.Fragment>
        );
      })}
    </div>
  );
}

/** The box for what programs it runs. The warning is the plain one the brief asks for. */
export function ProgramsContent({ plain, files }: { plain?: boolean; files: string[] }) {
  return (
    <div className="flex flex-col gap-2 text-sm" data-share-programs>
      {files.map((f) => (
        <div key={f} className="flex items-start gap-2"><span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind="shell" /></span>
          <span className="text-fg-2">{f}<span className="text-fg-dim"> · runs on this computer</span></span></div>
      ))}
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
