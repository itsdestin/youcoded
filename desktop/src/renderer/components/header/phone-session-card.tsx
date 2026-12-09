/**
 * One chat in the phone menu, open or previous — the same card for both.
 *
 * WHY (Destin, 2026-12-07: "cards for individual active/resumable sessions do not meet the requirements
 * i've laid out thus far"; walkthrough W-2: "refine/optimize how the session rows appear to capture the
 * best aspects of the desktop active/resume session cards, make buttons/options touch-accessible, polish
 * ux for changing session details/closing sessions"; phone-menu D-2: "match our usual card styling …
 * missing an outline?", "shrinking text and wrapping to two lines when name is too long. cant move icon";
 * "make text a smidge bigger in session tab"). The pieces are the Resume card's own (SessionCardDetails):
 * its surface, tag chips, Complete button and pin, so the phone and the desktop cards cannot drift.
 *
 * Look a, picked on the deck (Destin, 2026-12-08, N-3): a card per chat with a details icon and ✕ to close.
 * WHY not ⋯ (his note on that pick: "a different/new "details" button that just opens
 * our session details menu for that session (like the one used on desktop for close session menu/session details
 * status bar chip"; the round before: "i also dont know what's behind the 3-dot menu"): it opens the same
 * Session details popup as the status bar chip.
 */
import React from 'react';
import type { TagRecord } from '../../../shared/tags';
import type { SessionStatusColor } from '../StatusDot';
import { SESSION_CARD_SURFACE } from '../SessionCardDetails';
import { PinIcon } from '../tags/PinIcon';
import { ProviderIcon } from '../ProviderIcon';
import type { ProviderIconKey } from '../provider-brand';
import { formatRelativeTime } from '../../utils/format-time';
import { Tooltip, Dialog } from '../ui';
import { PHONE_DETAILS_ICON } from './phone-menu-options';
import { SessionDetails } from '../tags/SessionDetails';
import SessionRenameDialog from '../SessionRenameDialog';
import { useSessionMeta } from '../../hooks/useSessionMeta';
import { useTagRegistry } from '../../hooks/useTagRegistry';

export interface PhoneCardModel {
  id: string;
  name: string;
  folder: string;
  /** "Sonnet", "Qwen3 Coder …" — the model alone (record deck R-2). */
  model?: string;
  modelIcon?: ProviderIconKey;
  modelColor?: string;
  /** Previous chats: when it last ran. */
  lastModified?: number;
  /** Open chats: the worded status pill. */
  status?: { color: SessionStatusColor; isActive: boolean; pill: React.ReactNode };
  pinned: boolean;
  tags: TagRecord[];
  note: boolean;
  complete: boolean;
  /** The chat on screen right now. */
  current?: boolean;
}

/** Stable handlers (renderer-lists: a memoised row gets stable props) — each takes the card's id. */
export interface PhoneCardActions {
  open: (id: string) => void;
  details: (id: string) => void;
  /** The name's own rename button (both open and previous chats). */
  rename: (id: string) => void;
  close?: (id: string) => void;
}


const ICON_BTN = 'coarse-hit shrink-0 flex items-center justify-center w-7 h-7 rounded-sm text-fg-muted hover:text-fg hover:bg-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';

function CloseIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
    </svg>
  );
}
function FolderIcon() {
  return (
    <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
    </svg>
  );
}

// WHY two lines at most, and no tags line (Destin on the deck, 2026-12-07, N-3: "i want to explore limiting each row
// to no more than two lines (hide tag chips line)"): every card is the name, then where and on what it runs. A long
// name ends in "…" on its one line (RenameName); tags and the note stay one tap away, in Session details.

function Meta({ m, withTime = true }: { m: PhoneCardModel; withTime?: boolean }) {
  return (
    <span className="flex items-center gap-1.5 min-w-0 text-xs text-fg-muted">
      <span className="flex items-center gap-1 min-w-0"><FolderIcon /><span className="truncate">{m.folder}</span></span>
      {m.model && <>
        <span className="shrink-0">·</span>
        <span className="flex items-center gap-1 min-w-0">
          {m.modelIcon && <span className="shrink-0 flex" style={{ color: m.modelColor }}><ProviderIcon icon={m.modelIcon} size={11} /></span>}
          <span className="truncate">{m.model}</span>
        </span>
      </>}
      {withTime && m.lastModified !== undefined && <span className="shrink-0 ml-auto">{formatRelativeTime(m.lastModified)}</span>}
    </span>
  );
}

// WHY an icon (Destin, 2026-12-08, on the worded "Details" button: "this should be iconography"; 2026-12-09: "tag is
// the best ... more options"): the same square icon button as ✕ beside it. Which icon is on the deck
// (phone-menu-options.ts PHONE_DETAILS_ICON); the tag is the Resume card's own "Tags & note" icon, drawn here
// from the same outline as TagGlyph so the variants can build on it.
function DetailsGlyph() {
  const svg = (children: React.ReactNode) => (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
  );
  // The tag's outline, mirrored like TagGlyph so the point aims back into the card.
  const tag = (d = 'M3 12.5V4.5A1.5 1.5 0 014.5 3h8l8.5 8.5a1.5 1.5 0 010 2.1l-6.9 6.9a1.5 1.5 0 01-2.1 0L3 12.5z') => (
    <g transform="translate(24,0) scale(-1,1)"><path d={d} /><circle cx="7.75" cy="7.75" r="1.25" /></g>
  );
  // 2026-12-09, after six icons: "more like b" (the tag with a pencil). Four versions of the tag and pencil.
  const smallTag = (t: string, w: number) => (
    <g transform={t} strokeWidth={w}><path d="M3 12.5V4.5A1.5 1.5 0 014.5 3h8l8.5 8.5a1.5 1.5 0 010 2.1l-6.9 6.9a1.5 1.5 0 01-2.1 0L3 12.5z" /><circle cx="7.75" cy="7.75" r="1.25" /></g>
  );
  switch (PHONE_DETAILS_ICON) {
    case 'tagpen':
      // A smaller tag up and left, the pencil below and right of it, apart.
      return svg(<>{smallTag('translate(17,0) scale(-0.7,0.7)', 2.85)}<path d="M13.5 21.5l.8-3.3 5.4-5.4a1.6 1.6 0 012.3 2.3l-5.4 5.4z" /></>);
    case 'pentag':
      // The pencil leads, long across the box, a small tag hung at its top.
      return svg(<>{smallTag('translate(12,0) scale(-0.5,0.5)', 4)}<path d="M5 21l1.1-4.2L17.6 5.3a2 2 0 012.9 2.9L9 19.7z" /></>);
    case 'tagpenin':
      // The full tag, with the pencil drawn inside its body.
      return svg(<>{tag()}<path d="M9.5 15.5l.4-1.6 3.4-3.4a.9.9 0 011.3 1.3l-3.4 3.4z" strokeWidth={1.6} /></>);
    case 'tagpenover':
      // The full tag, the pencil laid over its lower corner.
      return svg(<>{smallTag('translate(21,0) scale(-0.85,0.85)', 2.35)}<path d="M12.5 22l.9-3.4 6-6a1.7 1.7 0 012.4 2.4l-6 6z" /></>);
    default:
      return svg(tag());
  }
}
function DetailsButton({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <Tooltip text="Session details">
      <button type="button" aria-label={`Details for ${m.name}`} aria-haspopup="dialog" className={ICON_BTN}
        onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); a.details(m.id); }}>
        <DetailsGlyph />
      </button>
    </Tooltip>
  );
}
function CloseButtonFor({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  if (!a.close) return null;
  return (
    <Tooltip text="Close session">
      <button type="button" aria-label={`Close ${m.name}`} className={`${ICON_BTN} hover:text-red-400`}
        onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); a.close?.(m.id); }}>
        <CloseIcon />
      </button>
    </Tooltip>
  );
}

/** The name, as a rename button: the session drawer's file name and Resume's card title do the same. A dotted
 *  underline and a pencil come in on hover; on a touch screen (no hover) the pencil always shows (touch-reveal).
 *  WHY (Destin, 2026-12-09: "reintroduce the hover-over-name rename feature used elsewhere with the existing icons
 *  and such"). */
function RenameName({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <button type="button" aria-label={`Rename ${m.name}`} aria-haspopup="dialog"
      className="group/name relative z-10 flex items-center gap-1.5 min-w-0 -ml-1 px-1 rounded-md cursor-text hover:bg-well transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); a.rename(m.id); }}>
      <span className="min-w-0 text-fg font-medium text-sm leading-snug truncate decoration-dotted underline-offset-[3px] group-hover/name:underline group-hover/name:decoration-fg-muted">{m.name}</span>
      <span className="text-fg-muted shrink-0 opacity-0 group-hover/name:opacity-100 touch-reveal">
        <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      </span>
    </button>
  );
}

/** A card per chat: name, then where and on what it runs; details and ✕ in the top-right corner. The open button
 *  fills the card behind its content, so the name can be a button of its own (a button cannot hold another). */
function CardA({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <div className={`${SESSION_CARD_SURFACE} relative ${m.current ? '!border-accent/60' : ''}`}>
      <button type="button" aria-label={`Open ${m.name}`} onClick={() => a.open(m.id)} className="coarse-roomy absolute inset-0 rounded-[inherit] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent" />
      <div className="relative pointer-events-none px-3 py-2.5 flex flex-col gap-1">
        {/* Only the name's line makes room for the corner buttons; the lines under it use the full width. */}
        <span className={`flex items-center gap-1.5 min-w-0 ${a.close ? 'mr-14' : 'mr-7'}`}>
          {m.pinned && <PinIcon className="w-3 h-3 shrink-0 text-fg-2" />}
          <span className="pointer-events-auto min-w-0 flex"><RenameName m={m} a={a} /></span>
        </span>
        <span className="flex items-center gap-2 min-w-0">
          <span className="flex-1 min-w-0"><Meta m={m} /></span>
          {m.status?.pill}
        </span>
      </div>
      {/* The buttons own the card's top-right corner, as on the Resume card; the name never runs under them.
          WHY -ml-1.5 on ✕ (Destin, 2026-12-09: "fix the spacing between the x and this icon"): two 28px buttons
          side by side left 13px of air between the two marks, wider than the marks themselves; now about 7px. */}
      <span className="absolute top-1.5 right-1.5 flex items-center">
        <DetailsButton m={m} a={a} />
        {a.close && <span className="-ml-1.5 flex"><CloseButtonFor m={m} a={a} /></span>}
      </span>
    </div>
  );
}

export const PhoneSessionCard = React.memo(function PhoneSessionCard({ model, actions }: { model: PhoneCardModel; actions: PhoneCardActions }) {
  return <CardA m={model} a={actions} />;
});

/** The space around and between cards: 12px from the screen's edges (the section labels' margin, round 6),
 *  8px between cards (guide: neighbouring boxes in one list). */
export function PhoneCardGroup({ children }: { children: React.ReactNode }) {
  return <div className="mx-3 my-1 flex flex-col gap-2">{children}</div>;
}

/** Session details for a card's Details button: the same popup as the status bar's
 *  "Tags & note" chip and Resume's organize icon — rename, tags, note, Pin to top, Mark complete — for an
 *  open chat or a previous one alike (both are stored by id). */
export function PhoneSessionDetails({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const meta = useSessionMeta(id);
  const registry = useTagRegistry();
  const [renaming, setRenaming] = React.useState(false);
  // WHY its own copy of the name (outside UX tester U3, 2026-12-07: after Save the heading "still showed the old
  // name"): the name was read once when this opened. The rename popup announces each save on the window.
  const [shownName, setShownName] = React.useState(name);
  React.useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ id: string; title: string }>).detail; if (d?.id === id && d.title) setShownName(d.title); };
    window.addEventListener('youcoded:session-renamed', on);
    return () => window.removeEventListener('youcoded:session-renamed', on);
  }, [id]);
  return (
    <>
      <Dialog noScreen="phone menu design option; the same popup as chat/tags" open onClose={onClose} title="Session details" size="panel">
        <SessionDetails
          name={shownName}
          onRename={() => setRenaming(true)}
          appliedIds={meta.tags}
          onToggleTag={meta.setTag}
          registry={registry}
          note={meta.note}
          onNote={meta.setNote}
          pin={{ pinned: !!meta.flags.priority, onPin: (next) => meta.setFlag('priority', next) }}
          complete={{ done: !!meta.flags.complete, onComplete: (next) => meta.setFlag('complete', next) }}
        />
      </Dialog>
      {renaming && <SessionRenameDialog id={id} name={shownName} onClose={() => setRenaming(false)} />}
    </>
  );
}
