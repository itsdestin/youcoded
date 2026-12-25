// The Built-in voices dropdown, grouped by family. The heading carries the download size or
// progress; a row has a name and one button (Download for the whole family, then Play/Stop).
// Keyboard and scroll behave like <Select>; Right Arrow does what the button does. Its own
// component because Select has no headings, group state or second button.
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from '../ui/ChevronDown';
import { Tooltip } from '../ui/Tooltip';
import { fieldClasses, FIELD_TRIGGER_STATES } from '../ui/field';
import { POPOVER_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { REVEAL_CHUNK, useChunkedReveal } from '../../hooks/use-chunked-reveal';

import type { BasicLang } from '../../../shared/tts-types';
/** A family with its own download. */
export type EngineId = 'device' | 'basic' | `basic-${Exclude<BasicLang, 'en'>}`;
/** `waiting` = another family is downloading. `failed` = the icon returns to Download. */
export type EngineInfo = { engine: EngineId; title: string; state: 'ready' | 'needs-download' | 'waiting' | 'downloading' | 'unavailable' | 'checking'; sizeMb?: number; percent?: number; failed?: boolean };
export type VoiceItem = { value: string; engine: EngineId; name: string; disabled?: boolean };

const G = ({ children, size = 14 }: { children: React.ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const PlayGlyph = () => <G><path d="M7 5v14l11-7z" /></G>;
const StopGlyph = () => <G><rect x="6" y="6" width="12" height="12" rx="2" /></G>;
const DownloadGlyph = () => <G><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" /><path d="M5 19h14" /></G>;
function ProgressRing({ percent }: { percent: number }) {
  const r = 9, c = 2 * Math.PI * r, p = Math.max(0, Math.min(100, percent));
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" strokeWidth={3} strokeLinecap="round" aria-hidden className="-rotate-90">
      <circle cx="12" cy="12" r={r} stroke="currentColor" opacity={0.25} />
      <circle cx="12" cy="12" r={r} stroke="currentColor" strokeDasharray={c} strokeDashoffset={c * (1 - p / 100)} />
    </svg>
  );
}

type Props = {
  items: readonly VoiceItem[];
  engines: readonly EngineInfo[];
  value: string;
  /** The saved voice may not be in `items`. */
  valueLabel: string;
  playingValue: string | null;
  onChange: (value: string) => void;
  onPlay: (value: string) => void;
  onDownload: (engine: EngineId) => void;
  onOpenChange: (open: boolean) => void;
  'aria-label': string;
};

type ControlKind = 'play' | 'stop' | 'download' | 'progress' | 'none';
/** One answer decides icon, spoken words and press. */
function controlFor(item: VoiceItem, e: EngineInfo | undefined, playing: boolean): { kind: ControlKind; label: string } {
  if (item.disabled || !e || e.state === 'unavailable' || e.state === 'checking' || e.state === 'waiting') return { kind: 'none', label: '' };
  if (e.state === 'downloading') return { kind: 'progress', label: `${e.title} is downloading, ${Math.round(e.percent ?? 0)} percent` };
  if (e.state === 'needs-download') return { kind: 'download', label: `${e.failed ? 'The download did not finish. Try again' : 'Download'}: ${e.title} voices (about ${e.sizeMb} MB)` };
  return playing ? { kind: 'stop', label: 'Stop the sample' } : { kind: 'play', label: `Play a sample of ${item.name}` };
}

type Row = { kind: 'heading'; key: string; info: EngineInfo } | { kind: 'voice'; key: string; item: VoiceItem };

/** Pressing it never chooses the row. */
function RowControl({ kind, label, percent, onPress, onAccent }: { kind: ControlKind; label: string; percent: number; onPress: () => void; onAccent: boolean }) {
  if (kind === 'none') return null;
  if (kind === 'progress') {
    return <span role="progressbar" aria-hidden="true" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100} aria-label={label} className={`shrink-0 inline-flex items-center ${onAccent ? 'text-on-accent' : 'text-fg-muted'}`}><ProgressRing percent={percent} /></span>;
  }
  return (
    // aria-hidden: children of role="option" are presentational, so the option itself carries the
    // words and Right Arrow the action.
    <Tooltip text={label}>
    <button type="button" tabIndex={-1} aria-hidden="true" aria-label={label} aria-pressed={kind === 'stop' ? true : undefined}
      // WHY mousedown is stopped: it would move focus off the trigger (and the list's keys), and the row's own click must never see this press.
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onClick={(e) => { e.stopPropagation(); onPress(); }}
      // -my-1 keeps the row the height of its text; a finger gets a 36px target (the row itself is 44px tall on touch).
      className="shrink-0 -my-1 w-6 h-6 pointer-coarse:w-9 pointer-coarse:h-9 inline-flex items-center justify-center rounded-full hover:bg-well focus-visible:outline-none">
      {kind === 'play' ? <PlayGlyph /> : kind === 'stop' ? <StopGlyph /> : <DownloadGlyph />}
    </button>
    </Tooltip>
  );
}

// Memoised on primitive props: 100+ voices, and a hover changes only two rows.
const VoiceRow = React.memo(function VoiceRow(p: {
  id: string; rowKey: string; name: string; selected: boolean; active: boolean; disabled: boolean; controlKind: ControlKind; controlLabel: string; percent: number;
  onHover: (key: string) => void; onPick: (key: string) => void; onPress: (key: string) => void;
}) {
  return (
    <div id={p.id} role="option" aria-selected={p.selected} aria-disabled={p.disabled || undefined} aria-description={p.controlKind === 'none' || p.controlKind === 'progress' ? undefined : `${p.controlLabel}. Press Right Arrow.`} data-active={p.active} data-key={p.rowKey}
      onMouseEnter={() => p.onHover(p.rowKey)} onClick={() => p.onPick(p.rowKey)}
      // Padding is on the outer wrapper so the fill stops short of the panel edge.
      className={`flex items-center gap-2 text-xs rounded-md px-2 py-2 pointer-coarse:min-h-11 cursor-pointer ${p.disabled ? 'text-fg-faint cursor-default' : p.selected ? 'bg-accent text-on-accent font-medium' : `text-fg-2 ${p.active ? 'bg-inset' : ''}`}`}>
      <span className="flex-1 min-w-0 truncate">{p.name}</span>
      <RowControl kind={p.controlKind} label={p.controlLabel} percent={p.percent} onAccent={p.selected} onPress={() => p.onPress(p.rowKey)} />
    </div>
  );
});

const Heading = React.memo(function Heading(p: { id: string; title: string; note: string | null }) {
  return <div id={p.id} className="px-3.5 pt-2 pb-0.5 flex items-baseline justify-between gap-2 text-xs font-medium text-fg-muted"><span>{p.title}</span>{p.note && <span className="font-normal text-2xs">{p.note}</span>}</div>;
});

function headingNote(e: EngineInfo): string | null {
  if (e.state === 'downloading') return `Downloading ${Math.round(e.percent ?? 0)}%`;
  if (e.state === 'waiting') return `About ${e.sizeMb} MB, after this download`;
  if (e.state === 'needs-download') return e.failed ? `Download did not finish. About ${e.sizeMb} MB` : `About ${e.sizeMb} MB to download`;
  return null;
}

export function ReadAloudVoiceList(p: Props) {
  const { items, engines, value } = p;
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ buffer: '', at: 0 });
  // Only keys and opening scroll to the highlight; hover doing it scrolled under the mouse.
  const scrollToActive = useRef(false);
  // A key scroll fires mouseenter on rows sliding under a resting mouse; ignore those.
  const keyScrolledAt = useRef(0);
  // Stable row handlers read the newest props through this.
  const latest = useRef(p); latest.current = p;

  const setOpenTold = (o: boolean) => { setOpen(o); latest.current.onOpenChange(o); };

  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    for (const e of engines) {
      const mine = items.filter((i) => i.engine === e.engine);
      if (!mine.length) continue;
      out.push({ kind: 'heading', key: `heading:${e.engine}`, info: e });
      for (const it of mine) out.push({ kind: 'voice', key: it.value, item: it });
    }
    return out;
  }, [items, engines]);
  const engineOf = (e: EngineId) => engines.find((x) => x.engine === e);
  const selectable = useMemo(() => rows.flatMap((r) => (r.kind === 'voice' && !r.item.disabled ? [r.key] : [])), [rows]);

  // The first chunk always reaches the chosen voice, so the list can open on it.
  const chosenAt = rows.findIndex((r) => r.kind === 'voice' && r.key === value);
  const { visible, hasMore, sentinelRef } = useChunkedReveal(rows, { resetKey: `${open}`, rootRef: listRef, active: open, chunk: Math.max(REVEAL_CHUNK, chosenAt + 8) });

  const measure = () => { const el = triggerRef.current; if (!el) return; const r = el.getBoundingClientRect(); const left = Math.max(8, r.left), top = r.bottom + 4; setRect((cur) => (cur && cur.left === left && cur.top === top && cur.width === r.width ? cur : { left, top, width: r.width })); };
  useLayoutEffect(() => {
    if (open) { measure(); scrollToActive.current = true; setActive(value); }
    // A stale rect made a second open scroll to the old row.
    else setRect(null);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  // Listeners only while open.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest('[data-select-portal]')) return;
      setOpenTold(false);
    };
    // The list's own scrolling cannot move the trigger.
    const reposition = (e: Event) => { if (e.target instanceof Node && panelRef.current?.contains(e.target)) return; measure(); };
    window.addEventListener('mousedown', onDown, true); window.addEventListener('scroll', reposition, true); window.addEventListener('resize', measure);
    return () => { window.removeEventListener('mousedown', onDown, true); window.removeEventListener('scroll', reposition, true); window.removeEventListener('resize', measure); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEscClose(open, () => setOpenTold(false));

  // `rect` in deps: the list is drawn one pass after `open`.
  const menuMounted = open && rect !== null;
  useLayoutEffect(() => {
    if (menuMounted && scrollToActive.current && active) {
      scrollToActive.current = false;
      listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [menuMounted, active]);

  const rowById = useMemo(() => { const m = new Map<string, Row>(); for (const r of rows) m.set(r.key, r); return m; }, [rows]);
  const controlOf = (key: string, playing: string | null) => { const r = rowById.get(key); if (!r || r.kind !== 'voice') return null; return controlFor(r.item, engines.find((x) => x.engine === r.item.engine), playing === key); };

  const hoverRow = useCallback((key: string) => { if (Date.now() - keyScrolledAt.current < 100) return; setActive(key); }, []);
  const pickRow = useCallback((key: string) => {
    const r = rowById.get(key);
    if (r?.kind === 'voice' && !r.item.disabled) { latest.current.onChange(r.item.value); setOpenTold(false); triggerRef.current?.focus(); }
  }, [rowById]); // eslint-disable-line react-hooks/exhaustive-deps
  const pressRow = useCallback((key: string) => {
    const r = rowById.get(key);
    if (r?.kind !== 'voice') return;
    const c = controlFor(r.item, latest.current.engines.find((x) => x.engine === r.item.engine), latest.current.playingValue === key);
    if (c.kind === 'download') latest.current.onDownload(r.item.engine); else if (c.kind === 'play' || c.kind === 'stop') latest.current.onPlay(r.item.value);
  }, [rowById]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) { if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); setOpenTold(true); } return; }
    if (e.key !== 'ArrowRight') keyScrolledAt.current = Date.now();
    const i = active ? selectable.indexOf(active) : -1;
    const go = (n: number) => { if (!selectable.length) return; scrollToActive.current = true; setActive(selectable[(n + selectable.length) % selectable.length]); };
    if (e.key === 'ArrowDown') { e.preventDefault(); go(i + 1); } // headings are not selectable, so arrows skip them
    else if (e.key === 'ArrowUp') { e.preventDefault(); go(i < 0 ? 0 : i - 1); }
    else if (e.key === 'Home') { e.preventDefault(); go(0); }
    else if (e.key === 'End') { e.preventDefault(); go(selectable.length - 1); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (active) pickRow(active); }
    else if (e.key === 'ArrowRight') { if (active) { e.preventDefault(); pressRow(active); } }
    else if (e.key === 'Tab') setOpenTold(false);
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Typeahead; keys within 500ms accumulate.
      const now = Date.now(), ta = typeahead.current;
      ta.buffer = now - ta.at < 500 ? ta.buffer + e.key.toLowerCase() : e.key.toLowerCase(); ta.at = now;
      const hit = selectable.find((k) => { const r = rowById.get(k); return r?.kind === 'voice' && r.item.name.toLowerCase().startsWith(ta.buffer); });
      if (hit) { scrollToActive.current = true; setActive(hit); }
    }
  };

  const playing = p.playingValue;
  const optionId = (key: string) => `${uid}-opt-${key}`;
  const groups: Array<{ head: Extract<Row, { kind: 'heading' }>; voices: Array<Extract<Row, { kind: 'voice' }>> }> = [];
  for (const r of visible) { if (r.kind === 'heading') groups.push({ head: r, voices: [] }); else groups[groups.length - 1]?.voices.push(r); }

  return (
    <>
      <button ref={triggerRef} type="button" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? `${uid}-listbox` : undefined} aria-label={p['aria-label']} aria-activedescendant={open && active ? optionId(active) : undefined}
        onClick={() => setOpenTold(!open)} onKeyDown={onKeyDown}
        className={fieldClasses('sm', `flex items-center justify-between gap-2 w-full text-left ${FIELD_TRIGGER_STATES}`)}>
        <span className="truncate">{p.valueLabel}</span>
        <ChevronDown className="w-3 h-3 shrink-0" />
      </button>
      {open && rect && createPortal(
        // One element, the model picker's panel.
        <div ref={panelRef} data-select-portal="" className="layer-surface fixed flex flex-col overflow-hidden rounded-md" onKeyDown={onKeyDown}
          style={{ left: rect.left, top: rect.top, width: rect.width, zIndex: POPOVER_Z, animation: 'dropdown-in 120ms cubic-bezier(0.16, 1, 0.3, 1) both' }}>
          <div ref={listRef} id={`${uid}-listbox`} role="listbox" aria-label={p['aria-label']} aria-description="Press Right Arrow on a voice to hear a sample or download its voices."
            // overscroll-contain: never scroll the panel behind.
            className="scroll-mask py-1.5 overflow-y-auto overscroll-contain" style={{ maxHeight: 238 }}>
            {groups.map(({ head, voices }) => (
              <div key={head.key} role="group" aria-labelledby={`${uid}-${head.key}`}>
                <Heading id={`${uid}-${head.key}`} title={head.info.title} note={headingNote(head.info)} />
                {voices.map((r) => {
                  const c = controlOf(r.key, playing) ?? { kind: 'none' as const, label: '' };
                  return (
                    <div key={r.key} className="px-1.5">
                      <VoiceRow id={optionId(r.key)} rowKey={r.key} name={r.item.name} selected={r.key === value} active={r.key === active} disabled={!!r.item.disabled}
                        controlKind={c.kind} controlLabel={c.label} percent={engineOf(r.item.engine)?.percent ?? 0} onHover={hoverRow} onPick={pickRow} onPress={pressRow} />
                    </div>
                  );
                })}
              </div>
            ))}
            {hasMore && <div ref={sentinelRef} className="h-px" />}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
