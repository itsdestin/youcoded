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
  close?: (id: string) => void;
}


// 32px squares (2026-12-09, Destin: buttons "still feel a bit too small for mobile"); coarse-hit still adds the 44px target.
const ICON_BTN = 'coarse-hit shrink-0 flex items-center justify-center w-8 h-8 rounded-sm text-fg-muted hover:text-fg hover:bg-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';

function CloseIcon() {
  return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
    </svg>
  );
}
function FolderIcon() {
  return (
    <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
    </svg>
  );
}

// WHY two lines at most, and no tags line (Destin on the deck, 2026-12-07, N-3: "i want to explore limiting each row
// to no more than two lines (hide tag chips line)"): every card is the name, then where and on what it runs. A long
// name ends in "…" on its one line; tags, the note and rename stay one tap away, in Session details.
// WHY no rename on the name itself (Destin, 2026-12-09, after trying it: "nevermind. go back. no rename button here.
// forgot this is touch surface. just the details button."): on a phone the whole card opens the chat.
function Name({ name }: { name: string }) {
  // 16px name, 13px details line (2026-12-09, Destin: text "still feel[s] a bit too small for mobile"; 12-07: "make
  // text a smidge bigger in session tab"): the phone chat apps' list sizes, one step up from the computer's 14/12.
  return <span className="min-w-0 text-fg font-medium text-base leading-snug truncate">{name}</span>;
}

function Meta({ m, withTime = true }: { m: PhoneCardModel; withTime?: boolean }) {
  return (
    <span className="flex items-center gap-1.5 min-w-0 text-sm-tight text-fg-muted">
      <span className="flex items-center gap-1 min-w-0"><FolderIcon /><span className="truncate">{m.folder}</span></span>
      {m.model && <>
        <span className="shrink-0">·</span>
        <span className="flex items-center gap-1 min-w-0">
          {m.modelIcon && <span className="shrink-0 flex" style={{ color: m.modelColor }}><ProviderIcon icon={m.modelIcon} size={12} /></span>}
          <span className="truncate">{m.model}</span>
        </span>
      </>}
      {withTime && m.lastModified !== undefined && <span className="shrink-0 ml-auto">{formatRelativeTime(m.lastModified)}</span>}
    </span>
  );
}

// WHY this icon (Destin: on a worded "Details" button, 2026-12-08, "this should be iconography"; 2026-12-09, after
// three, six and five drawn icons, he picked the tag with a pencil): the tag is Resume's own icon for this same popup,
// and the pencil says it changes things. Same square button as ✕ beside it. The tag is TagGlyph's outline, mirrored
// so its point aims back into the card, drawn smaller to leave the pencil room.
function DetailsGlyph() {
  return (
    <svg className="w-[18px] h-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <g transform="translate(17,0) scale(-0.7,0.7)" strokeWidth={2.85}><path d="M3 12.5V4.5A1.5 1.5 0 014.5 3h8l8.5 8.5a1.5 1.5 0 010 2.1l-6.9 6.9a1.5 1.5 0 01-2.1 0L3 12.5z" /><circle cx="7.75" cy="7.75" r="1.25" /></g>
      <path d="M13.5 21.5l.8-3.3 5.4-5.4a1.6 1.6 0 012.3 2.3l-5.4 5.4z" />
    </svg>
  );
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

/** A card per chat: name, then where and on what it runs; details and ✕ in the top-right corner. */
function CardA({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <div className={`${SESSION_CARD_SURFACE} relative ${m.current ? '!border-accent/60' : ''}`}>
      <button type="button" onClick={() => a.open(m.id)} className="coarse-roomy w-full text-left px-3 py-3 flex flex-col gap-1 transition-colors active:bg-edge rounded-lg">
        {/* Only the name's line makes room for the corner buttons; the lines under it use the full width. */}
        <span className={`flex items-start gap-1.5 min-w-0 ${a.close ? 'mr-16' : 'mr-8'}`}>
          {m.pinned && <PinIcon className="w-3.5 h-3.5 mt-1 shrink-0 text-fg-2" />}
          <Name name={m.name} />
        </span>
        <span className="flex items-center gap-2 min-w-0">
          <span className="flex-1 min-w-0"><Meta m={m} /></span>
          {m.status?.pill}
        </span>
      </button>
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
