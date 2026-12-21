// DESIGN-ONLY (card 267, owner feedback 2026-12-21): three alternative voice lists for the Read-aloud card, drawn only in the workbench (`?readAloudList=a|b|c`).
// The shipped card still uses the shared <Select>; this file is read ONLY through ReadAloudVoice's workbench-gated branch and is deleted (or folded into Select) once the owner picks.
// What all three fix, from the owner's words:
//   - "not visually styled like existing dropdowns/list": text-xs and py-2 rows, the model picker's `layer-surface rounded-md` panel, its row/selected recipe.
//   - "clicking play on an undownloaded voice only shows the error behind the open dropdown": a voice that is not on the computer shows a DOWNLOAD icon instead of play,
//     and the download's progress is drawn ON THE ROW inside the open list, then the icon turns into play when the voice is ready.
//   - "the play button needs to match the rest of the app's iconography": outline glyphs, stroke 2.25, round caps (ReadAloudChip's Play/Stop), with a matching download tray and a progress ring.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from '../ui/ChevronDown';
import { fieldClasses, FIELD_TRIGGER_STATES } from '../ui/field';
import { SearchFilterPill } from '../ui/SearchFilterPill';
import { POPOVER_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';

export type ListLayout = 'a' | 'b' | 'c';
export type EngineId = 'device' | 'basic' | 'builtin';
/** One engine's state as the list needs it. `failed` = the last download did not finish (the icon goes back to Download, said so). */
export type EngineInfo = { engine: EngineId; title: string; state: 'ready' | 'needs-download' | 'downloading' | 'unavailable' | 'checking'; sizeMb?: number; percent?: number; failed?: boolean; voiceCount: number };
export type VoiceItem = { value: string; engine: EngineId; name: string; fullLabel: string; disabled?: boolean };

// ── glyphs: the app's outline style (ReadAloudChip: stroke 2.25, round caps and joins) ────────────────────────────────────────────────
const G = ({ children, size = 14 }: { children: React.ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const PlayGlyph = () => <G><path d="M7 5v14l11-7z" /></G>;
const StopGlyph = () => <G><rect x="6" y="6" width="12" height="12" rx="2" /></G>;
// An arrow going down into a tray: "get this onto the computer".
const DownloadGlyph = () => <G><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" /><path d="M5 19h14" /></G>;
// The ring: a faint full circle with the done part drawn over it from the top. Drawn at 16px so it sits where the icon sat.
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
  layout: ListLayout;
  items: readonly VoiceItem[];
  engines: readonly EngineInfo[];
  value: string;
  /** Full label of the saved choice, for the closed field (the saved voice may not be in `items`). */
  valueLabel: string;
  playingValue: string | null;
  onChange: (value: string) => void;
  onPlay: (value: string) => void;
  onDownload: (engine: EngineId) => void;
  onOpenChange: (open: boolean) => void;
  'aria-label': string;
  /** Photos only: scroll the open list this far down (to show the groups below the first). */
  initialScroll?: number | null;
};

/** What a row's button is. WHY a function and not three components: the same answer decides the icon, the words read aloud and what a press does. */
function controlFor(item: VoiceItem, e: EngineInfo | undefined, playing: boolean): { kind: 'play' | 'stop' | 'download' | 'progress' | 'none'; label: string } {
  if (item.disabled || !e || e.state === 'unavailable' || e.state === 'checking') return { kind: 'none', label: '' };
  if (e.state === 'downloading') return { kind: 'progress', label: `${e.title} is downloading, ${Math.round(e.percent ?? 0)} percent` };
  if (e.state === 'needs-download') return { kind: 'download', label: `${e.failed ? 'The download did not finish. Try again' : 'Download'}: ${e.title} voices (about ${e.sizeMb} MB)` };
  return playing ? { kind: 'stop', label: 'Stop the sample' } : { kind: 'play', label: `Play a sample of ${item.name}` };
}

/** The little button at a row's right. Pressing it never chooses the row (mousedown is stopped, as in <Select>). */
function RowControl({ kind, label, percent, onPress, onAccent = false, hideNumber = false }: { kind: ReturnType<typeof controlFor>['kind']; label: string; percent?: number; onPress: () => void; onAccent?: boolean; hideNumber?: boolean }) {
  if (kind === 'none') return null;
  if (kind === 'progress') {
    // WHY not a button: nothing to press while it downloads; the ring and the number are the answer, and the row's name stays readable beside them.
    return <span role="progressbar" aria-valuenow={Math.round(percent ?? 0)} aria-valuemin={0} aria-valuemax={100} aria-label={label} className={`shrink-0 inline-flex items-center gap-1.5 text-2xs tabular-nums ${onAccent ? 'text-on-accent' : 'text-fg-muted'}`}><ProgressRing percent={percent ?? 0} />{!hideNumber && `${Math.round(percent ?? 0)}%`}</span>;
  }
  return (
    <button type="button" tabIndex={-1} aria-label={label} aria-pressed={kind === 'stop' ? true : undefined} title={label}
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onClick={(e) => { e.stopPropagation(); onPress(); }}
      className="shrink-0 -my-1 w-6 h-6 pointer-coarse:w-9 pointer-coarse:h-9 inline-flex items-center justify-center rounded-full hover:bg-well focus-visible:outline-none">
      {kind === 'play' ? <PlayGlyph /> : kind === 'stop' ? <StopGlyph /> : <DownloadGlyph />}
    </button>
  );
}

export function ReadAloudVoiceList(p: Props) {
  const { layout, items, engines, value } = p;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const engineOf = (e: EngineId) => engines.find((x) => x.engine === e);
  const setOpenTold = (o: boolean) => { setOpen(o); p.onOpenChange(o); };

  const measure = () => { const el = triggerRef.current; if (!el) return; const r = el.getBoundingClientRect(); setRect({ left: Math.max(8, r.left), top: r.bottom + 4, width: r.width }); };
  useLayoutEffect(() => { if (open) { measure(); setActive(value); } else { setRect(null); setQuery(''); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { const t = e.target as Node; if (triggerRef.current?.contains(t) || panelRef.current?.contains(t)) return; setOpenTold(false); };
    const reposition = (e: Event) => { if (e.target instanceof Node && panelRef.current?.contains(e.target)) return; measure(); };
    window.addEventListener('mousedown', onDown, true); window.addEventListener('scroll', reposition, true); window.addEventListener('resize', measure);
    return () => { window.removeEventListener('mousedown', onDown, true); window.removeEventListener('scroll', reposition, true); window.removeEventListener('resize', measure); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEscClose(open, () => setOpenTold(false));

  // ── What the list holds, per layout ─────────────────────────────────────────────────────────────────────────────────────────────
  // C only: an engine that is NOT on the computer is ONE row ("YouCoded basic · 8 voices · 64 MB") with the download icon; its voices appear once it is downloaded.
  type Row = { kind: 'voice'; item: VoiceItem } | { kind: 'engine'; info: EngineInfo } | { kind: 'heading'; info: EngineInfo };
  const q = query.trim().toLowerCase();
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    if (layout === 'c') {
      const hit = (i: VoiceItem) => !q || i.fullLabel.toLowerCase().includes(q);
      for (const it of items) { const e = engines.find((x) => x.engine === it.engine); if (e && e.state !== 'needs-download' && e.state !== 'downloading' && hit(it)) out.push({ kind: 'voice', item: it }); }
      for (const e of engines) if ((e.state === 'needs-download' || e.state === 'downloading') && (!q || e.title.toLowerCase().includes(q))) out.push({ kind: 'engine', info: e });
      return out;
    }
    if (layout === 'b') {
      for (const e of engines) {
        const mine = items.filter((i) => i.engine === e.engine);
        if (!mine.length) continue;
        out.push({ kind: 'heading', info: e });
        for (const it of mine) out.push({ kind: 'voice', item: it });
      }
      return out;
    }
    for (const it of items) out.push({ kind: 'voice', item: it });
    return out;
  }, [layout, items, engines, q]);
  // WHY chunked: a device can list 100+ voices; the list of the person's own things draws 50 at a time (renderer-lists.md).
  const { visible, hasMore, sentinelRef } = useChunkedReveal(rows, { resetKey: `${layout}|${q}`, rootRef: listRef, active: open });
  const selectable = rows.filter((r) => r.kind !== 'heading' && !(r.kind === 'voice' && r.item.disabled));
  const keyOf = (r: Row) => (r.kind === 'voice' ? r.item.value : r.kind === 'engine' ? `engine:${r.info.engine}` : `heading:${r.info.engine}`);

  const pickRow = (r: Row) => {
    if (r.kind === 'voice' && !r.item.disabled) { p.onChange(r.item.value); setOpenTold(false); triggerRef.current?.focus(); }
    else if (r.kind === 'engine') p.onDownload(r.info.engine);
  };
  const pressRow = (r: Row) => {
    if (r.kind === 'engine') { if (r.info.state === 'needs-download') p.onDownload(r.info.engine); return; }
    if (r.kind !== 'voice') return;
    const c = controlFor(r.item, engineOf(r.item.engine), p.playingValue === r.item.value);
    if (c.kind === 'download') p.onDownload(r.item.engine); else if (c.kind === 'play' || c.kind === 'stop') p.onPlay(r.item.value);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) { if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); setOpenTold(true); } return; }
    const i = selectable.findIndex((r) => keyOf(r) === active);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = selectable[(Math.max(i, 0) + (e.key === 'ArrowDown' ? 1 : -1) + selectable.length) % selectable.length]; if (n) { setActive(keyOf(n)); } }
    else if (e.key === 'Enter' || (e.key === ' ' && layout !== 'c')) { e.preventDefault(); if (selectable[i]) pickRow(selectable[i]); }
    else if (e.key === 'ArrowRight' && selectable[i]) { e.preventDefault(); pressRow(selectable[i]); }
    else if (e.key === 'Tab') setOpenTold(false);
  };
  useLayoutEffect(() => { if (open && rect && p.initialScroll && listRef.current) listRef.current.scrollTop = p.initialScroll; }, [open, !!rect]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { if (p.initialScroll) return; listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' }); }, [active, rect]);

  // ── One row ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  // The model picker's row: text-xs, py-2, rounded, selected = accent fill with on-accent text, hover = inset. Padding sits on an outer px-1.5 so the fill stops short of the panel edge, as there.
  const rowShell = (key: string, selected: boolean, isActive: boolean, disabled: boolean, onClick: () => void, children: React.ReactNode) => (
    <div key={key} className="px-1.5">
      <div role="option" aria-selected={selected} aria-disabled={disabled || undefined} data-active={isActive} onMouseEnter={() => !disabled && setActive(key)} onClick={onClick}
        className={`flex items-center gap-2 text-xs rounded-md px-2 py-2 cursor-pointer ${disabled ? 'text-fg-faint cursor-default' : selected ? 'bg-accent text-on-accent font-medium' : `text-fg-2 ${isActive ? 'bg-inset' : ''}`}`}>
        {children}
      </div>
    </div>
  );
  const renderRow = (r: Row) => {
    const key = keyOf(r);
    if (r.kind === 'heading') {
      const e = r.info, notThere = e.state === 'needs-download' || e.state === 'downloading';
      // WHY the existing small-label look (SectionLabel: text-xs medium muted) and the size only while it is not downloaded; one download fetches every voice of the group.
      return <div key={key} className="px-3.5 pt-2 pb-0.5 flex items-baseline justify-between gap-2 text-xs font-medium text-fg-muted"><span>{e.title}</span>{notThere && <span className="font-normal text-2xs">{e.state === 'downloading' ? `Downloading ${Math.round(e.percent ?? 0)}%` : `About ${e.sizeMb} MB to download`}</span>}</div>;
    }
    if (r.kind === 'engine') {
      const e = r.info;
      const c = e.state === 'downloading' ? { kind: 'progress' as const, label: `${e.title} is downloading, ${Math.round(e.percent ?? 0)} percent` } : { kind: 'download' as const, label: `${e.failed ? 'The download did not finish. Try again' : 'Download'}: ${e.title} voices (about ${e.sizeMb} MB)` };
      return rowShell(key, false, active === key, false, () => pressRow(r), <>
        <span className="flex-1 min-w-0 truncate">{e.title}<span className="text-fg-muted"> · {e.voiceCount} voices · {e.state === 'downloading' ? 'downloading' : `about ${e.sizeMb} MB`}</span></span>
        <RowControl kind={c.kind} label={c.label} percent={e.percent} onPress={() => pressRow(r)} />
      </>);
    }
    const it = r.item, sel = it.value === value, c = controlFor(it, engineOf(it.engine), p.playingValue === it.value);
    return rowShell(key, sel, active === key, !!it.disabled, () => pickRow(r), <>
      <span className="flex-1 min-w-0 truncate">
        {layout === 'a' ? it.fullLabel : it.name}
        {/* The model picker's own idiom: the source follows the name, dimmer. */}
        {layout === 'c' && <span className={sel ? 'opacity-70' : 'text-fg-muted'}> · {engineOf(it.engine)?.title}</span>}
      </span>
      <RowControl kind={c.kind} label={c.label} percent={engineOf(it.engine)?.percent} onPress={() => pressRow(r)} onAccent={sel} hideNumber={layout === 'b'} />
    </>);
  };

  return (
    <>
      <button ref={triggerRef} type="button" aria-haspopup="listbox" aria-expanded={open} aria-label={p['aria-label']} onClick={() => setOpenTold(!open)} onKeyDown={onKeyDown}
        className={fieldClasses('sm', `flex items-center justify-between gap-2 w-full text-left ${FIELD_TRIGGER_STATES}`)}>
        <span className="truncate">{p.valueLabel}</span>
        <ChevronDown className="w-3 h-3 shrink-0" />
      </button>
      {open && rect && createPortal(
        // WHY layer-surface + rounded-md and POPOVER_Z: the model picker's panel, so this list is made of the same stuff as the list it should match (the shared <Select> used OverlayPanel at radius-lg).
        <div ref={panelRef} data-select-portal="" className="layer-surface fixed flex flex-col overflow-hidden rounded-md" onKeyDown={onKeyDown}
          style={{ left: rect.left, top: rect.top, width: rect.width, zIndex: POPOVER_Z, animation: 'dropdown-in 120ms cubic-bezier(0.16, 1, 0.3, 1) both' }}>
          {layout === 'c' && <div className="p-2 border-b border-edge-dim"><SearchFilterPill value={query} onChange={setQuery} placeholder="Search voices…" inputAriaLabel="Search voices" /></div>}
          <div ref={listRef} role="listbox" aria-label={p['aria-label']} className="scroll-mask py-1.5 overflow-y-auto overscroll-contain" style={{ maxHeight: 238 }}>
            {visible.map(renderRow)}
            {hasMore && <div ref={sentinelRef} className="h-px" />}
            {!rows.length && <p className="text-xs text-fg-muted text-center py-4 px-4">No voices match.</p>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
