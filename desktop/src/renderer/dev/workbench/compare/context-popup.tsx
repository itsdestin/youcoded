// src/renderer/dev/workbench/compare/context-popup.tsx
//
// Context popup redesign (card #342, deck docs/active/design/2026-12-10-context-popup).
// Three arrangements of the popup's BODY, built from the real primitives — the
// Dialog title bar, (i) and ✕ stay exactly as today, so they are not drawn here
// (the 'panel' frame renders a dialog's contents, never the fixed-position Dialog).
//
// WHY each candidate is operable: the new size control has one state worth trying
// by hand — picking a size smaller than what the chat already holds asks first
// (Destin's answer on the ground-rules page: "Allow it, ask first", plus "offer
// summary/compaction if needed"). The fake chat below holds 310k so 250k triggers it.
import React, { useState } from 'react';
import {
  Button,
  CARD_LEVEL_1,
  CARD_LEVEL_2,
  Callout,
  ProgressBar,
  SectionLabel,
  SegmentedTabs,
  SettingRow,
} from '../../../components/ui';
import type { Candidate } from './types';
import SettingsExplainer from '../../../components/SettingsExplainer';
import { CONTEXT_INFO_INTRO, CONTEXT_INFO_SECTIONS, CONTEXT_INFO_SIZE } from '../../../components/ContextPopup';

type Size = '250k' | '500k' | '1m';
const SIZE_TABS = [
  { id: '250k', label: '250k' },
  { id: '500k', label: '500k' },
  { id: '1m', label: '1M' },
] as const;
const SIZE_TOKENS: Record<Size, number> = { '250k': 250_000, '500k': 500_000, '1m': 1_000_000 };
const USED = 310_000; // the fake chat's current size — more than 250k on purpose
const DISPLAY_TABS = [
  { id: 'percent', label: 'Percentage' },
  { id: 'tokens', label: 'Count' },
];

const k = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}k`);

/** Shared fake state: the chat's size, the pending smaller size awaiting an answer,
 *  and the status-bar display choice. Identical in all three candidates, so the
 *  comparison is only about arrangement. */
function useFakeChat(initialDisplay = 'percent', initialPending: Size | null = null, initialSize: Size = '500k') {
  const [size, setSize] = useState<Size>(initialSize);
  const [pending, setPending] = useState<Size | null>(initialPending);
  const [display, setDisplay] = useState(initialDisplay);
  const [note, setNote] = useState<string | null>(null);
  const choose = (id: string) => {
    const next = id as Size;
    setNote(null);
    if (SIZE_TOKENS[next] < USED) { setPending(next); return; }
    setPending(null);
    setSize(next);
  };
  const window = SIZE_TOKENS[size];
  const leftPct = Math.round(100 - (USED / window) * 100);
  return {
    size, pending, display, setDisplay, choose, leftPct, window, note, used: USED,
    confirm: () => { if (pending) { setSize(pending); setNote(`Summarizing to fit ${k(SIZE_TOKENS[pending])}…`); setPending(null); } },
    cancel: () => setPending(null),
  };
}
type Chat = ReturnType<typeof useFakeChat>;

/** The ask-first notice for a smaller size. Same in every candidate: a warning
 *  Callout inside the size card, its buttons inside it at the right (guide:
 *  Status and notices), filled main action last. */
function ShrinkAsk({ chat }: { chat: Chat }) {
  if (!chat.pending) return null;
  return (
    <Callout
      tone="warning"
      actionsPlacement="below"
      actions={<>
        <Button variant="secondary" size="sm" onClick={chat.cancel}>Cancel</Button>
        <Button size="sm" onClick={chat.confirm}>Summarize</Button>
      </>}
    >
      This chat holds {k(USED)}, more than {k(SIZE_TOKENS[chat.pending])}. Summarize it to fit?
    </Callout>
  );
}

/** The production split button (ContextPopup.tsx's documented hand-rolled
 *  exception), copied verbatim apart from a `compact` size for row placement. */
function CompactSplit({ compact = false, fill = false }: { compact?: boolean; fill?: boolean }) {
  const pad = compact ? 'py-1 px-3 text-xs' : 'py-2 px-3 text-sm';
  return (
    <div className={`flex ${compact && !fill ? '' : 'w-full'} rounded-lg overflow-hidden border border-accent`}>
      <button className={`flex-1 ${pad} font-medium bg-accent text-on-accent hover:bg-accent/90 transition-colors`}>
        {compact ? 'Compact' : 'Compact conversation'}
      </button>
      <button aria-label="Customize compact instructions" className="px-2 bg-accent text-on-accent border-l border-on-accent/30 hover:bg-accent/90 transition-colors flex items-center justify-center">
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
        </svg>
      </button>
    </div>
  );
}

/** How much room is left: the number leads, the count sits under it, the bar
 *  below. Replaces today's centred 3xl number in an otherwise empty box. */
// Round 3 (Destin: round 2 "somehow all got meaningfully worse"; round 1's flaw was the
// reading box's empty right half): the round-1 designs, unchanged except that the
// reading puts the number and the count on ONE line, so nothing sits half-empty.
const TightReading = React.createContext(false);

function Reading({ chat }: { chat: Chat }) {
  const tight = React.useContext(TightReading);
  if (tight) return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xl font-semibold text-fg tabular-nums">{chat.leftPct}% left</span>
        <span className="text-xs text-fg-muted tabular-nums">{k(USED)} of {k(chat.window)} used</span>
      </div>
      <ProgressBar percent={100 - chat.leftPct} aria-label="Context used" />
      {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
    </div>
  );
  return (
    <div className="space-y-2">
      <div>
        <div className="text-xl font-semibold text-fg tabular-nums">{chat.leftPct}% left</div>
        <div className="text-2xs text-fg-muted tabular-nums">{k(USED)} of {k(chat.window)} used</div>
      </div>
      <ProgressBar percent={100 - chat.leftPct} aria-label="Context used" />
      {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
    </div>
  );
}

const sizeTabs = (chat: Chat) => (
  <SegmentedTabs variant="nested" aria-label="This chat's context size" tabs={SIZE_TABS} value={chat.pending ?? chat.size} onChange={chat.choose} />
);
const displayTabs = (chat: Chat) => (
  <SegmentedTabs variant="nested" aria-label="Status bar shows" tabs={DISPLAY_TABS} value={chat.display} onChange={chat.setDisplay} />
);

// ── A · Rows, like Settings ────────────────────────────────────────────────────
// Every control is a setting row. Compact and Clear become rows with their button
// at the right, so their explanations live in the row's hint instead of loose lines.
function RowsDesign() {
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3`}><Reading chat={chat} /></div>
      <section className="space-y-2">
        <SectionLabel>This chat</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <div className="space-y-2">
            <SettingRow header variant="item" title="Size" description="New chats start at 500k" />
            {sizeTabs(chat)}
            <ShrinkAsk chat={chat} />
          </div>
          <SettingRow header variant="item" title="Compact" description="Summarize so far and keep going" control={<CompactSplit compact />} />
          <SettingRow header variant="item" title="Clear" description="Start over. No summary is kept" control={<Button variant="danger-outline" size="sm">Clear</Button>} />
        </div>
      </section>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>{displayTabs(chat)}</div>
      </section>
    </div>
  );
}

// ── B · Room card, buttons at the bottom ──────────────────────────────────────
// How much room you have and how big the chat may grow are ONE idea, so they share
// the top card. Compact and Clear stack full width at the foot, main one on top
// (guide: two buttons stacked in a narrow popup).
function RoomDesign() {
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <Reading chat={chat} />
        <div className="space-y-2">
          <SettingRow header variant="item" title="Size of this chat" description="New chats start at 500k" />
          {sizeTabs(chat)}
          <ShrinkAsk chat={chat} />
        </div>
      </div>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>{displayTabs(chat)}</div>
      </section>
      <div className="space-y-2">
        <CompactSplit />
        <Button variant="danger-outline" size="lg" className="w-full">Clear and start over</Button>
      </div>
    </div>
  );
}

// ── C · Actions beside the reading ────────────────────────────────────────────
// The two things you do when running low sit right under the number, side by side
// sharing the width. Size and display each get their own labelled card below.
function ActionsDesign() {
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <Reading chat={chat} />
        <div className="grid grid-cols-2 gap-2">
          <CompactSplit compact fill />
          <Button variant="danger-outline" size="sm" className="w-full">Clear</Button>
        </div>
      </div>
      <section className="space-y-2">
        <SectionLabel>Size of this chat</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          {sizeTabs(chat)}
          <p className="text-2xs text-fg-muted">New chats start at 500k</p>
          <ShrinkAsk chat={chat} />
        </div>
      </section>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>{displayTabs(chat)}</div>
      </section>
    </div>
  );
}

// ── Round 2 ───────────────────────────────────────────────────────────────────
// Destin on round 1 (deck Q-7): "i hate all of these. look at how much empty dead
// space you introduced" (marked: the reading card, a big number with an empty right
// half) and "there are definitely better/more intuitive ways to organize this".
// So every line here carries something at BOTH ends or spans the width; short
// choices sit at the right of their row instead of on a row of their own; and the
// popup goes back to its narrow 340 size.

/** Short choices at the right of a row: same tab strip, held to its content. */
const rightTabs = (chat: Chat, which: 'size' | 'display') => which === 'size'
  ? <SegmentedTabs variant="nested" aria-label="This chat's context size" tabs={SIZE_TABS} value={chat.pending ?? chat.size} onChange={chat.choose} className="w-40" />
  : <SegmentedTabs variant="nested" aria-label="Status bar shows" tabs={[{ id: 'percent', label: '%' }, { id: 'tokens', label: 'Count' }]} value={chat.display} onChange={chat.setDisplay} className="w-32" />;

// A · The number and its fix on one line. "38% left" with Compact at its right,
// the bar under both; one "This chat" card of rows for everything you set.
function LineDesign() {
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <SettingRow header variant="nav" title={`${chat.leftPct}% left`} description={`${k(USED)} of ${k(chat.window)} used`} control={<CompactSplit compact />} />
        <ProgressBar percent={100 - chat.leftPct} aria-label="Context used" />
        {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
      </div>
      <section className="space-y-2">
        <SectionLabel>This chat</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          <SettingRow header variant="item" title="Size" description="New chats: 500k" control={rightTabs(chat, 'size')} />
          <ShrinkAsk chat={chat} />
          <SettingRow header variant="item" title="Status bar" description="Shows the percentage" control={rightTabs(chat, 'display')} />
          <SettingRow header variant="item" title="Start over" description="Clears it. No summary kept" control={<Button variant="danger-outline" size="sm">Clear</Button>} />
        </div>
      </section>
    </div>
  );
}

/** A meter whose stops ARE the size choice: the bar runs 0 → 1M, filled to what the
 *  chat holds, and the part past the chosen size is dimmed — so "how full" and "how
 *  big" read as one picture. NEW control (no app part does this); the stops are the
 *  app's own small outlined/filled buttons. */
function SizeMeter({ chat }: { chat: Chat }) {
  const max = 1_000_000;
  const capPct = (SIZE_TOKENS[chat.pending ?? chat.size] / max) * 100;
  const usedPct = (USED / max) * 100;
  return (
    <div className="space-y-1.5">
      <div className="relative h-1.5 rounded-full bg-inset overflow-hidden">
        <div className="absolute inset-y-0 left-0 bg-accent rounded-full" style={{ width: `${usedPct}%` }} />
        <div className="absolute inset-y-0 right-0 bg-canvas/60" style={{ width: `${100 - capPct}%` }} />
      </div>
      <div className="relative h-7">
        {SIZE_TABS.map((t) => {
          const at = (SIZE_TOKENS[t.id as Size] / max) * 100;
          const on = (chat.pending ?? chat.size) === t.id;
          const pos = at === 100 ? { right: 0 } : { left: `${at}%`, transform: 'translateX(-50%)' };
          return (
            <Button key={t.id} size="sm" variant={on ? 'primary' : 'secondary'} className="absolute top-0" style={pos} onClick={() => chat.choose(t.id)}>{t.label}</Button>
          );
        })}
      </div>
    </div>
  );
}

// B · The bar is the size picker. Used and size on one line, then a bar from 0 to
// 1M whose stops (250k / 500k / 1M) you press; Compact and Clear share a row.
function MeterDesign() {
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-sm font-medium text-fg tabular-nums">{chat.leftPct}% left</span>
          <span className="text-2xs text-fg-muted tabular-nums">{k(USED)} of {k(chat.window)} used</span>
        </div>
        <SizeMeter chat={chat} />
        <ShrinkAsk chat={chat} />
        {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
        {/* WHY a two-column grid: equal halves, so the red Clear never reads as the bigger action. */}
        <div className="grid grid-cols-2 gap-2">
          <CompactSplit compact fill />
          <Button variant="danger-outline" size="sm" className="w-full">Clear</Button>
        </div>
      </div>
      <div className={`${CARD_LEVEL_1} p-3`}>
        <SettingRow header variant="item" title="Status bar shows" control={rightTabs(chat, 'display')} />
      </div>
    </div>
  );
}

// C · The reading moves into the title's second line (the Dialog subtitle, drawn
// by ContextPopup for this candidate), so the body is ONE card of four rows.
function TitleDesign() {
  const chat = useFakeChat();
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
      <ProgressBar percent={100 - chat.leftPct} aria-label="Context used" />
      <SettingRow header variant="item" title="Size" description="New chats: 500k" control={rightTabs(chat, 'size')} />
      <ShrinkAsk chat={chat} />
      <SettingRow header variant="item" title="Compact" description="Summarize and keep going" control={<CompactSplit compact />} />
      <SettingRow header variant="item" title="Start over" description="No summary kept" control={<Button variant="danger-outline" size="sm">Clear</Button>} />
      <SettingRow header variant="item" title="Status bar" description="Shows the percentage" control={rightTabs(chat, 'display')} />
    </div>
  );
}

export const CONTEXT_POPUP_R2: Candidate[] = [
  { id: 'line', label: 'Number and Compact on one line', note: 'Compact sits at the right of "38% left"; one card of rows for size, status bar and Clear.', render: () => <LineDesign /> },
  { id: 'meter', label: 'The bar is the size picker', note: 'A bar from 0 to 1M; press 250k, 500k or 1M on it. Compact and Clear share a row.', render: () => <MeterDesign /> },
  { id: 'title', label: 'Reading in the title', note: 'The title\'s second line says how full it is; the body is one card of rows.', render: () => <TitleDesign /> },
];

/** The subtitle candidate C puts under the popup's title (fake chat: 310k of 500k). */
export const CONTEXT_DESIGN_SUBTITLE: Record<string, string> = { title: '38% left · 310k of 500k used' };

export const CONTEXT_POPUP_CANDIDATES: Candidate[] = [
  { id: 'rows', label: 'Rows, like Settings', note: 'Size, Compact and Clear are setting rows in one "This chat" card.', render: () => <RowsDesign /> },
  { id: 'room', label: 'Room card, buttons at the bottom', note: 'Room left and size share the top card; Compact and Clear stack at the foot.', render: () => <RoomDesign /> },
  { id: 'actions', label: 'Actions beside the reading', note: 'Compact and Clear sit under the number; size gets its own card.', render: () => <ActionsDesign /> },
];

export const CONTEXT_POPUP_R3: Candidate[] = CONTEXT_POPUP_CANDIDATES.map((c) => ({
  ...c, id: `${c.id}-tight`, note: `${c.note} Number and count on one line.`,
  render: () => <TightReading.Provider value>{c.render()}</TightReading.Provider>,
}));

// ── Round 4 ───────────────────────────────────────────────────────────────────
// Destin (deck Q-7, round 4): "lets try b+c. the context-selector [bar] directly
// above the compact/clear buttons. restyle compact/clear to better match app design
// guide/principles. no "size of this chat" needed. fully restyled how "context used
// so far" is displayed".
// So: ONE top card (B's shared card) = how much is used → the 250k/500k/1M strip
// with no label → Clear and Compact side by side (C's placement). Status bar choice
// keeps its own card. Three candidates differ ONLY in how "used so far" is drawn.
//
// Buttons, restyled to the guide: two side by side, the filled one on the RIGHT and
// the outlined one left of it (Buttons → "Two buttons, side by side"), both the same
// height and the theme's control corner (rounded-control, never rounded-lg). Compact
// keeps its split for instructions (a documented, Destin-approved exception), now
// drawn on the control radius at a size-lg Button's height and text so the pair match.

function CompactSplitMd() {
  return (
    <div className="flex w-full rounded-control overflow-hidden border border-transparent">
      <button className="flex-1 h-9 px-3 text-sm font-medium bg-accent text-on-accent hover:bg-accent/90 transition-colors">Compact</button>
      <button aria-label="Compact with instructions" className="w-9 h-9 bg-accent text-on-accent border-l border-on-accent/30 hover:bg-accent/90 transition-colors flex items-center justify-center">
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
        </svg>
      </button>
    </div>
  );
}

function ActionPair() {
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button variant="danger-outline" size="lg" className="w-full h-9">Clear</Button>
      <CompactSplitMd />
    </div>
  );
}

const left = (chat: Chat) => chat.window - USED;

/** Ring: a round gauge of what is LEFT, its figures beside it. */
function RingUsage({ chat }: { chat: Chat }) {
  const r = 22; const c = 2 * Math.PI * r; const leftFrac = chat.leftPct / 100;
  return (
    <div className="flex items-center gap-3">
      <svg width="56" height="56" viewBox="0 0 56 56" className="shrink-0 -rotate-90" aria-label={`${chat.leftPct}% left`}>
        <circle cx="28" cy="28" r={r} fill="none" strokeWidth="6" className="stroke-current text-inset" />
        <circle cx="28" cy="28" r={r} fill="none" strokeWidth="6" strokeLinecap="round" className="stroke-current text-accent"
          strokeDasharray={`${c * leftFrac} ${c}`} />
      </svg>
      <div className="min-w-0">
        <div className="text-lg font-semibold text-fg tabular-nums">{k(left(chat))} left</div>
        <div className="text-xs text-fg-muted tabular-nums">{k(USED)} of {k(chat.window)} used · {chat.leftPct}% free</div>
      </div>
    </div>
  );
}

/** Thick bar: the used part carries its own figure, the free part carries its own. */
function BarUsage({ chat }: { chat: Chat }) {
  const usedPct = 100 - chat.leftPct;
  return (
    <div className="relative h-9 rounded-control bg-inset overflow-hidden" role="meter" aria-valuenow={usedPct} aria-valuemin={0} aria-valuemax={100} aria-label="Context used">
      <div className="absolute inset-y-0 left-0 bg-accent flex items-center px-3" style={{ width: `${usedPct}%` }}>
        <span className="text-xs font-medium text-on-accent tabular-nums whitespace-nowrap">{k(USED)} used</span>
      </div>
      <div className="absolute inset-y-0 right-0 flex items-center px-3">
        <span className="text-xs font-medium text-fg tabular-nums">{k(left(chat))} left</span>
      </div>
    </div>
  );
}

/** Two figures: what is left and what is used, each in its own nested box, a thin bar under both. */
function PairUsage({ chat }: { chat: Chat }) {
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <div className={`${CARD_LEVEL_2} px-3 py-2`}>
          <div className="text-lg font-semibold text-fg tabular-nums">{k(left(chat))}</div>
          <div className="text-2xs text-fg-muted">left · {chat.leftPct}%</div>
        </div>
        <div className={`${CARD_LEVEL_2} px-3 py-2`}>
          <div className="text-lg font-semibold text-fg tabular-nums">{k(USED)}</div>
          <div className="text-2xs text-fg-muted">used of {k(chat.window)}</div>
        </div>
      </div>
      <ProgressBar percent={100 - chat.leftPct} aria-label="Context used" />
    </div>
  );
}

function Round4({ chat, usage }: { chat: Chat; usage: React.ReactNode }) {
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        {usage}
        {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
        <SegmentedTabs variant="nested" aria-label="This chat's context size" tabs={SIZE_TABS} value={chat.pending ?? chat.size} onChange={chat.choose} />
        <ShrinkAsk chat={chat} />
        <ActionPair />
      </div>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>{displayTabs(chat)}</div>
      </section>
    </div>
  );
}
function RingDesign() { const chat = useFakeChat(); return <Round4 chat={chat} usage={<RingUsage chat={chat} />} />; }
function BarDesign() { const chat = useFakeChat(); return <Round4 chat={chat} usage={<BarUsage chat={chat} />} />; }
function PairDesign() { const chat = useFakeChat(); return <Round4 chat={chat} usage={<PairUsage chat={chat} />} />; }

export const CONTEXT_POPUP_R4: Candidate[] = [
  { id: 'ring', label: 'Ring', note: 'A round gauge of what is left, the figures beside it.', render: () => <RingDesign /> },
  { id: 'bar', label: 'Thick bar with figures', note: 'One tall bar; the used part and the free part each carry their figure.', render: () => <BarDesign /> },
  { id: 'pair', label: 'Two figures', note: 'Left and used as two boxed figures, a thin bar under both.', render: () => <PairDesign /> },
];

// ── Round 5 ───────────────────────────────────────────────────────────────────
// Destin (Q-7, round 5): "i kinda like ring more than the others, but its far too
// busy/repetitive". Round 4's ring said the same fact three times (190k left, 310k
// used, 38% free). Each version here says it ONCE: the ring carries the share, one
// short line carries the amount.

function Ring({ chat, size = 56, label = true }: { chat: Chat; size?: number; label?: boolean }) {
  // WHY thinner when labelled: "38%" needs room inside the ring.
  const stroke = label ? 4 : 5; const r = size / 2 - stroke; const c = 2 * Math.PI * r;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-label={`${chat.leftPct}% left`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="stroke-current text-inset" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" className="stroke-current text-accent"
          strokeDasharray={`${c * chat.leftPct / 100} ${c}`} />
      </svg>
      {label && <span className="absolute inset-0 flex items-center justify-center text-2xs font-semibold text-fg tabular-nums">{chat.leftPct}%</span>}
    </div>
  );
}

/** A: the share inside the ring; the amount beside it, said once. */
function RingInside({ chat }: { chat: Chat }) {
  return (
    <div className="flex items-center gap-3">
      <Ring chat={chat} />
      <div className="min-w-0">
        <div className="text-lg font-semibold text-fg tabular-nums">{k(left(chat))} left</div>
        <div className="text-xs text-fg-muted tabular-nums">of {k(chat.window)}</div>
      </div>
    </div>
  );
}

/** B: a plain ring and one line of words. */
function RingOneLine({ chat }: { chat: Chat }) {
  return (
    <div className="flex items-center gap-3">
      <Ring chat={chat} size={40} label={false} />
      <span className="text-base font-semibold text-fg tabular-nums">{k(left(chat))} of {k(chat.window)} left</span>
    </div>
  );
}

function RingRowDesign() {
  // C: the ring sits on the size line itself, so the top card is two lines tall.
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <div className="flex items-center gap-3">
          <Ring chat={chat} size={48} />
          <div className="flex-1 min-w-0">
            <SegmentedTabs variant="nested" aria-label="This chat's context size" tabs={SIZE_TABS} value={chat.pending ?? chat.size} onChange={chat.choose} />
          </div>
        </div>
        {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
        <ShrinkAsk chat={chat} />
        <ActionPair />
      </div>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>{displayTabs(chat)}</div>
      </section>
    </div>
  );
}
function RingInsideDesign() { const chat = useFakeChat(); return <Round4 chat={chat} usage={<RingInside chat={chat} />} />; }
function RingOneLineDesign() { const chat = useFakeChat(); return <Round4 chat={chat} usage={<RingOneLine chat={chat} />} />; }

export const CONTEXT_POPUP_R5: Candidate[] = [
  { id: 'ring-inside', label: 'Share in the ring', note: '38% inside the ring; "190k left of 500k" beside it.', render: () => <RingInsideDesign /> },
  { id: 'ring-line', label: 'Ring and one line', note: 'A plain ring and "190k of 500k left".', render: () => <RingOneLineDesign /> },
  { id: 'ring-row', label: 'Ring on the size line', note: 'The ring sits left of the size choice.', render: () => <RingRowDesign /> },
];

// ── Round 6 ───────────────────────────────────────────────────────────────────
// Destin picked "ring on the size line" (Q-7, round 6): "make the ring slightly
// larger, the switcher slight smaller, then add ##k/##k under the percent in the
// ring. make clear/compact buttons slightly smaller. add a "Session management"
// header above the main box. let me see a variant that removes the second outer
// container around "status bar shows"".

/** Small ring with the share inside; used/size in small text under the ring.
 *  WHY (Destin, round 8: "lets try putting it under ring. and make ring a bit smaller"):
 *  with the count outside, the ring only has to hold "38%", so it can shrink to 44,
 *  and the count goes back to the app's 11px smallest text (no exception needed). */
function BigRing({ chat }: { chat: Chat }) {
  const size = 44; const stroke = 2.5; const r = size / 2 - stroke; const c = 2 * Math.PI * r;
  return (
    <div className="shrink-0 flex flex-col items-center gap-1">
      <div className="relative" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-label={`${chat.leftPct}% left`}>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="stroke-current text-inset" />
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" className="stroke-current text-accent"
            strokeDasharray={`${c * chat.leftPct / 100} ${c}`} />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold text-fg tabular-nums">{chat.leftPct}%</span>
      </div>
      {/* WHY 9px (Destin, round 9: "subtext is still too big. should be roughly the width of
          the circle"): at 11px it ran wider than the ring. This is the one place below the
          app's 11px floor, which he chose to allow here; the build names the size. */}
      <span className="leading-none text-fg-muted tabular-nums whitespace-nowrap" style={{ fontSize: 9 }}>{k(USED)}/{k(chat.window)}</span>
    </div>
  );
}

// Smaller buttons: a size-md Button's text at h-8. In the build this becomes a size
// on the shared split button, not a copy.
function SmallActionPair() {
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button variant="danger-outline" className="w-full h-8">Clear</Button>
      <div className="flex w-full rounded-control overflow-hidden border border-transparent">
        <button className="flex-1 h-8 px-3 text-xs font-medium bg-accent text-on-accent hover:bg-accent/90 transition-colors">Compact</button>
        <button aria-label="Compact with instructions" className="w-8 h-8 bg-accent text-on-accent border-l border-on-accent/30 hover:bg-accent/90 transition-colors flex items-center justify-center">
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
          </svg>
        </button>
      </div>
    </div>
  );
}

// Smaller switcher: shorter tabs. Mockup-only class; the build adds a small size to
// SegmentedTabs itself so every caller can use it.
// WHY taller now (Destin, round 9: "the switcher bar should be taller so it all looks
// more balanced together"): the earlier ask made it shorter; py-2 brings it close to
// the ring's height. The build adds the size to SegmentedTabs itself.
const SMALL_TABS = '[&_button]:py-2';

function Round6({ bare }: { bare: boolean }) {
  const chat = useFakeChat();
  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <SectionLabel>Session management</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <div className="flex items-center gap-3">
            <BigRing chat={chat} />
            <div className="flex-1 min-w-0">
              <SegmentedTabs variant="nested" className={SMALL_TABS} aria-label="This chat's context size" tabs={SIZE_TABS} value={chat.pending ?? chat.size} onChange={chat.choose} />
            </div>
          </div>
          {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
          <ShrinkAsk chat={chat} />
          <SmallActionPair />
        </div>
      </section>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        {bare ? displayTabs(chat) : <div className={`${CARD_LEVEL_1} p-3`}>{displayTabs(chat)}</div>}
      </section>
    </div>
  );
}

export const CONTEXT_POPUP_R6: Candidate[] = [
  { id: 'r6-boxed', label: 'Status bar choice in its box', note: 'Round 5 pick with his changes.', render: () => <Round6 bare={false} /> },
  { id: 'r6-bare', label: 'Status bar choice without the box', note: 'Same, minus the outer box around the status bar choice.', render: () => <Round6 bare /> },
];

// ── Round 7 (deck round 10) ───────────────────────────────────────────────────
// Destin: "circle and switcher should be aligned side-by-side and be roughly the same
// height. inside the circle, we should show JUSt percent OR ##k/##k depending on
// whether percentage or count is selected. put the numbers above one another instead
// of a / between."
// So the ring follows the "Status bar shows" choice: the popup and the status bar
// always speak in the same unit. Nothing sits under the ring any more, and the two
// stacked numbers fit inside at the app's normal smallest text (no 9px exception).

/** Ring the height of the switcher (~42px tall with its frame). */
function UnitRing({ chat }: { chat: Chat }) {
  const size = 44; const stroke = 2.5; const r = size / 2 - stroke; const c = 2 * Math.PI * r;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="stroke-current text-inset" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" className="stroke-current text-accent"
          strokeDasharray={`${c * chat.leftPct / 100} ${c}`} />
      </svg>
      {chat.display === 'percent' ? (
        <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold text-fg tabular-nums" aria-label={`${chat.leftPct}% left`}>{chat.leftPct}%</span>
      ) : (
        <span className="absolute inset-0 flex flex-col items-center justify-center leading-none tabular-nums" aria-label={`${k(chat.used)} of ${k(chat.window)} used`}>
          <span className="text-2xs font-semibold text-fg">{k(chat.used)}</span>
          <span className="w-5 border-t border-edge my-0.5" aria-hidden />
          <span className="text-2xs text-fg-muted">{k(chat.window)}</span>
        </span>
      )}
    </div>
  );
}

type Kind = 'cloud' | 'claude' | 'local';

/** The approved design (deck round 10) and its other states, for the walkthrough:
 *  a Claude Code chat, a local-model chat, a model that can't reach the chosen size,
 *  and the ask that appears when a smaller size is picked. */
function Round7({ display, kind = 'cloud', cap, pending, size }: { display: string; kind?: Kind; cap?: number; pending?: Size; size?: Size }) {
  const base = useFakeChat(display, pending ?? null, size ?? '500k');
  // WHY derived: a capped, Claude Code or local chat runs at a window other than the
  // chosen tier, and the ring must show what the chat really holds.
  const window = kind === 'claude' ? 1_000_000 : kind === 'local' ? 128_000 : cap && cap < base.window ? cap : base.window;
  const used = kind === 'local' ? 41_000 : USED;
  const chat: Chat = { ...base, window, used, leftPct: Math.round(100 - (used / window) * 100) };
  const sizeControl = kind === 'claude' ? (
    <div className="flex-1 min-w-0">
      <div className="text-sm text-fg tabular-nums">{k(window)}</div>
      <div className="text-2xs text-fg-muted">Set by Claude Code</div>
    </div>
  ) : kind === 'local' ? (
    <div className="flex-1 min-w-0 flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div className="text-sm text-fg tabular-nums">{k(window)}</div>
        <div className="text-2xs text-fg-muted">Set in Local models</div>
      </div>
      <Button variant="secondary" size="sm">Change</Button>
    </div>
  ) : (
    <div className="flex-1 min-w-0">
      <SegmentedTabs variant="nested" className={SMALL_TABS} aria-label="This chat's context size" tabs={SIZE_TABS} value={chat.pending ?? chat.size} onChange={chat.choose} />
    </div>
  );
  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <SectionLabel>Session management</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <div className="flex items-center gap-3">
            <UnitRing chat={chat} />
            {sizeControl}
          </div>
          {kind === 'cloud' && cap && cap < base.window && (
            <p className="text-2xs text-fg-2">This model holds up to {k(cap)}, so this chat uses {k(cap)}.</p>
          )}
          {chat.note && <p className="text-2xs text-fg-2">{chat.note}</p>}
          <ShrinkAsk chat={chat} />
          <SmallActionPair />
        </div>
      </section>
      <section className="space-y-2">
        <SectionLabel>Status bar shows</SectionLabel>
        {displayTabs(chat)}
      </section>
    </div>
  );
}

/** The (i) page with its new Size section first; today's sections follow unchanged. */
function InfoDesign() {
  return <SettingsExplainer intro={CONTEXT_INFO_INTRO} sections={[CONTEXT_INFO_SIZE, ...CONTEXT_INFO_SECTIONS]} />;
}

export const CONTEXT_POPUP_R7: Candidate[] = [
  { id: 'r7-percent', label: 'Percentage chosen', note: 'Ring shows 38%.', render: () => <Round7 display="percent" /> },
  { id: 'r7-count', label: 'Count chosen', note: 'Ring shows 310k over 500k.', render: () => <Round7 display="tokens" /> },
  { id: 'r7-shrink', label: 'Asked before shrinking', note: '250k picked while the chat holds 310k.', render: () => <Round7 display="percent" pending="250k" /> },
  { id: 'r7-capped', label: 'Model holds less', note: '1M chosen; the model holds 400k.', render: () => <Round7 display="percent" size="1m" cap={400_000} /> },
  { id: 'r7-claude', label: 'Claude Code chat', note: 'Size set by Claude Code.', render: () => <Round7 display="percent" kind="claude" /> },
  { id: 'r7-local', label: 'Local model chat', note: 'Size set in Local models.', render: () => <Round7 display="percent" kind="local" /> },
  { id: 'r7-info', label: 'The (i) page', note: 'A Size section first.', render: () => <InfoDesign /> },
];

/** The same bodies, by id, for the real popup's workbench-only design switch
 *  (`?contextDesign=`), so the deck photographs them inside the real Dialog. */
export function ContextDesignBody({ id }: { id: string }) {
  const c = [...CONTEXT_POPUP_CANDIDATES, ...CONTEXT_POPUP_R2, ...CONTEXT_POPUP_R3, ...CONTEXT_POPUP_R4, ...CONTEXT_POPUP_R5, ...CONTEXT_POPUP_R6, ...CONTEXT_POPUP_R7].find((x) => x.id === id);
  return <>{c ? c.render() : null}</>;
}
