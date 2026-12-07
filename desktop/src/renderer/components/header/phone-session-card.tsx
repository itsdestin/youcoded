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
 * Three looks are drawn for the deck (phone-menu-options.ts → PHONE_CARDS):
 *  a — a card per chat with one ⋯ button for everything about it (Session details) and ✕ to close;
 *  b — the Resume card as it is: pencil by the name, pin / tags / complete icons in the corner, ✕ to close;
 *  c — one card per section holding plain rows, each with a ⋯ button (more chats on screen).
 */
import React from 'react';
import type { TagRecord } from '../../../shared/tags';
import type { SessionStatusColor } from '../StatusDot';
import { SESSION_CARD_SURFACE, CompleteToggle } from '../SessionCardDetails';
import { TagChip, TagStack } from '../tags/TagChip';
import { TagGlyph, NotePageGlyph } from '../tags/glyphs';
import { PinIcon } from '../tags/PinIcon';
import { ProviderIcon } from '../ProviderIcon';
import type { ProviderIconKey } from '../provider-brand';
import { formatRelativeTime } from '../../utils/format-time';
import { Tooltip, CARD_LEVEL_1, Dialog } from '../ui';
import { SessionDetails } from '../tags/SessionDetails';
import SessionRenameDialog from '../SessionRenameDialog';
import { useSessionMeta } from '../../hooks/useSessionMeta';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import type { PhoneCardStyle } from './phone-menu-options';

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
  rename?: (id: string) => void;
  complete?: (id: string, next: boolean) => void;
  close?: (id: string) => void;
}

// A name past this many letters drops a size and may wrap to two lines; the icons beside it stay put.
const LONG_NAME = 30;

const ICON_BTN = 'coarse-hit shrink-0 flex items-center justify-center w-7 h-7 rounded-sm text-fg-muted hover:text-fg hover:bg-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';

function MoreIcon() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}
function CloseIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
    </svg>
  );
}
function PencilIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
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

function Name({ name }: { name: string }) {
  const long = name.length > LONG_NAME;
  return (
    <span className={`min-w-0 text-fg font-medium break-words ${long ? 'text-sm-tight leading-snug line-clamp-2' : 'text-sm leading-snug truncate'}`}>
      {name}
    </span>
  );
}

function Tags({ m }: { m: PhoneCardModel }) {
  if (m.tags.length === 0 && !m.note) return null;
  return (
    <span className="flex items-center gap-1 min-w-0 flex-wrap">
      {m.tags.length >= 3 ? <TagStack tags={m.tags} /> : m.tags.map((t) => <TagChip key={t.id} tag={t} />)}
      {m.note && <NotePageGlyph className="w-3 h-3 text-fg-faint" />}
    </span>
  );
}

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

function DetailsButton({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <Tooltip text="Session details">
      <button type="button" aria-label={`Details for ${m.name}`} aria-haspopup="dialog" className={ICON_BTN}
        onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); a.details(m.id); }}>
        <MoreIcon />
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

/** a — card per chat, ⋯ for everything about it. */
function CardA({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <div className={`${SESSION_CARD_SURFACE} relative ${m.current ? '!border-accent/60' : ''}`}>
      <button type="button" onClick={() => a.open(m.id)} className="coarse-roomy w-full text-left px-3 py-2.5 flex flex-col gap-1">
        {/* Only the name's line makes room for the corner buttons; the lines under it use the full width. */}
        <span className={`flex items-start gap-1.5 min-w-0 ${a.close ? 'mr-14' : 'mr-7'}`}>
          {m.pinned && <PinIcon className="w-3 h-3 mt-1 shrink-0 text-fg-2" />}
          <Name name={m.name} />
        </span>
        <Tags m={m} />
        <span className="flex items-center gap-2 min-w-0">
          <span className="flex-1 min-w-0"><Meta m={m} /></span>
          {m.status?.pill}
        </span>
      </button>
      {/* The buttons own the card's top-right corner, as on the Resume card; the name never runs under them. */}
      <span className="absolute top-1.5 right-1.5 flex items-center">
        <DetailsButton m={m} a={a} />
        <CloseButtonFor m={m} a={a} />
      </span>
    </div>
  );
}

/** b — the Resume card itself: pencil, pin, tags and complete in view. */
function CardB({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <div className={`${SESSION_CARD_SURFACE} relative ${m.current ? '!border-accent/60' : ''}`}>
      <button type="button" onClick={() => a.open(m.id)} className="coarse-roomy w-full text-left px-3 py-2.5 flex flex-col gap-1">
        <span className={`flex min-w-0 ${a.close ? 'mr-28' : 'mr-21'}`}><Name name={m.name} /></span>
        <Tags m={m} />
        <span className="flex items-center gap-2 min-w-0">
          <span className="flex-1 min-w-0"><Meta m={m} /></span>
          {m.status?.pill}
        </span>
      </button>
      <span className="absolute top-1.5 right-1.5 flex items-center">
        {a.rename && (
          <Tooltip text="Rename">
            <button type="button" aria-label={`Rename ${m.name}`} className={ICON_BTN}
              onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); a.rename?.(m.id); }}>
              <PencilIcon />
            </button>
          </Tooltip>
        )}
        <Tooltip text={m.pinned ? 'Pinned · tags & note' : 'Tags & note'}>
          <button type="button" aria-label={`Organize ${m.name}`} aria-haspopup="dialog" className={ICON_BTN}
            onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); a.details(m.id); }}>
            {m.pinned ? <PinIcon className="w-3.5 h-3.5 text-fg-2" /> : <TagGlyph className="w-4 h-4" />}
          </button>
        </Tooltip>
        {a.complete && <CompleteToggle done={m.complete} name={m.name} onToggle={(next) => a.complete?.(m.id, next)} className={ICON_BTN} />}
        <CloseButtonFor m={m} a={a} />
      </span>
    </div>
  );
}

/** c — a plain row; the section draws one card around all its rows (PhoneCardGroup). */
function RowC({ m, a }: { m: PhoneCardModel; a: PhoneCardActions }) {
  return (
    <div className={`relative rounded-md ${m.current ? 'bg-accent/10' : 'hover:bg-inset'}`}>
      <button type="button" onClick={() => a.open(m.id)} className="coarse-roomy w-full text-left px-2.5 py-2 flex flex-col gap-0.5">
        <span className={`flex items-start gap-1.5 min-w-0 ${a.close ? 'mr-14' : 'mr-7'}`}>
          {m.pinned && <PinIcon className="w-3 h-3 mt-1 shrink-0 text-fg-2" />}
          <Name name={m.name} />
        </span>
        <span className="flex items-center gap-2 min-w-0">
          <span className="flex-1 min-w-0"><Meta m={m} /></span>
          {m.status?.pill}
        </span>
        <Tags m={m} />
      </button>
      <span className="absolute top-1 right-1 flex items-center">
        <DetailsButton m={m} a={a} />
        <CloseButtonFor m={m} a={a} />
      </span>
    </div>
  );
}

export const PhoneSessionCard = React.memo(function PhoneSessionCard({ model, look, actions }: { model: PhoneCardModel; look: PhoneCardStyle; actions: PhoneCardActions }) {
  if (look === 'b') return <CardB m={model} a={actions} />;
  if (look === 'c') return <RowC m={model} a={actions} />;
  return <CardA m={model} a={actions} />;
});

/** The space around and between cards: 12px from the screen's edges (the section labels' margin, round 6),
 *  8px between cards (guide: neighbouring boxes in one list). Look c wraps the rows in one first-level card. */
export function PhoneCardGroup({ look, children }: { look: PhoneCardStyle; children: React.ReactNode }) {
  if (look === 'c') return <div className={`${CARD_LEVEL_1} mx-3 my-1 p-1 flex flex-col gap-0.5`}>{children}</div>;
  return <div className="mx-3 my-1 flex flex-col gap-2">{children}</div>;
}

/** Session details for a card's ⋯ (or its tag icon in look b): the same popup as the status bar's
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
