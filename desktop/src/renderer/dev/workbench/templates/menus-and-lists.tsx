/**
 * @name Menus and pick lists
 * @kind surface template
 * @job Picking one thing: a small menu under a button, a dropdown, or a list you search, under its field or as a titled jump popup, with a search box above five choices, a grey highlight and a centered last row under a thin line.
 * @picture template/small-menu, template/dropdown, template/search-list, template/quick-picker, template/quick-picker-search
 * @instead The browser’s own dropdown, a hand-made popover, a last row that looks like one more choice, a second line or a tick on the rows of a list under its field, a black or outlined highlight in a list you search, a highlight squarer than its menu, a search box for five choices or fewer, or an × beside the search
 * @surfaces marketplace/skills#account-menu, projects/switcher
 * @dont dont/menus-and-lists
 * @approved yes
 * @basis For the two lists you search, Destin approved the app’s own folder list and project switcher, not these samples of them.
 */
import '../../../components/ui/Dialog.css';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Button, CloseButton, Menu, MenuRadioItem, PillButton, SearchFilterPill, SectionLabel, Select } from '../../../components/ui';
import { ChevronDown } from '../../../components/ui/ChevronDown';
import { fieldClasses, FIELD_TRIGGER_STATES } from '../../../components/ui/field';
import { NoteIcon } from '../../../components/Icons';
import { OverlayPanel, POPOVER_Z, Scrim } from '../../../components/overlays/Overlay';
import { TrashIcon } from '../../../components/project-view/icons';
import { useEscClose } from '../../../hooks/use-esc-close';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import { useScrollFade } from '../../../hooks/useScrollFade';
import { prefersTouchInput } from '../../../utils/touch-input';

/** A highlight's corner inside a box: the box's own corner less its border and the gap around the rows. */
const PICKER_ROW = { borderRadius: 'calc(var(--radius-xl) - 1px - 0.5rem)' };

/** A few choices under a pill or an icon. */
export function StatusMenu() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<'Online' | 'Away'>('Online');
  return (
    <Menu open={open} onOpenChange={setOpen} align="right" label="Your status" className="w-56 [&_[aria-checked=true]]:bg-inset [&_[aria-checked=true]]:ring-1 [&_[aria-checked=true]]:ring-edge"
      trigger={<PillButton tone={status === 'Online' ? 'ok' : 'neutral'} dot open={open} onClick={() => setOpen(!open)} aria-label={`Your status: ${status}`}>{status}</PillButton>}>
      <MenuRadioItem checked={status === 'Online'} onSelect={() => setStatus('Online')} hint="Friends can invite you to a game.">Online</MenuRadioItem>
      <MenuRadioItem checked={status === 'Away'} onSelect={() => setStatus('Away')} hint="Friends see you, but can’t invite you.">Away</MenuRadioItem>
    </Menu>
  );
}

/** Many choices, or long names. Its name sits above it. The picked one is filled here, and grey in a list you search. */
export function LanguageDropdown() {
  const [value, setValue] = useState('en');
  return (
    <div>
      <div className="text-xs font-medium text-fg mb-1.5">Language</div>
      <Select aria-label="Language" value={value} onChange={setValue} className="w-full"
        options={[{ value: 'none', label: 'No selection' }, { value: 'en', label: 'English' }, { value: 'es', label: 'Spanish' }, { value: 'fr', label: 'French' }, { value: 'de', label: 'German' }, { value: 'ja', label: 'Japanese' }]} />
    </div>
  );
}

/** The last row's line fades out at both ends. A border, because a 1px-high box is two screen pixels thick at some zooms. */
const FADE = 'linear-gradient(to right, transparent, #000 8%, #000 92%, transparent)';
const FOOT_LINE = { maskImage: FADE, WebkitMaskImage: FADE };
/** With more choices than this, the list gets its search box. */
const SEARCH_ABOVE = 5;

/** A list you search, under its field: the model menu and the folder list. Rows are names only, "none" is a row like
 *  the others, the picked row is grey, and the last row stays in view while the list scrolls. */
export function NotebookField({ notebooks, value, onChange, onManage }: {
  notebooks: Pick<Notebook, 'id' | 'name'>[]; value: string | null; onChange: (id: string | null) => void; onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [place, setPlace] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const fieldRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useScrollFade<HTMLDivElement>();
  useEscClose(open, () => setOpen(false));

  // Drawn on the body, because the card or popup around the field would cut it off.
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const field = fieldRef.current?.getBoundingClientRect();
      if (!field) return;
      // The keyboard on a phone shrinks only the visual viewport.
      const view = window.visualViewport;
      const below = (view ? Math.min(window.innerHeight, view.offsetTop + view.height) : window.innerHeight) - field.bottom - 12;
      const above = field.top - 12;
      const up = below < 180 && above > below;
      const width = Math.min(Math.max(field.width, 320), window.innerWidth - 16);
      const left = Math.max(8, Math.min(field.left + field.width / 2 - width / 2, window.innerWidth - width - 8));
      setPlace({ ...(up ? { bottom: window.innerHeight - field.top + 4 } : { top: field.bottom + 4 }), left, width, maxHeight: Math.max(180, up ? above : below) });
    };
    const outside = (e: MouseEvent) => {
      if (!fieldRef.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node)) setOpen(false);
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    window.visualViewport?.addEventListener('resize', measure);
    document.addEventListener('mousedown', outside);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      window.visualViewport?.removeEventListener('resize', measure);
      document.removeEventListener('mousedown', outside);
    };
  }, [open]);

  const choices = [{ id: null, name: 'No notebook' }, ...notebooks];
  const shown = choices.filter((c) => c.name.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div>
      <div className="text-xs font-medium text-fg mb-1.5">Notebook</div>
      <button ref={fieldRef} type="button" aria-label="Notebook" aria-expanded={open} onClick={() => { setQuery(''); setOpen(!open); }}
        className={fieldClasses('sm', `w-full text-left flex items-center gap-1.5 ${FIELD_TRIGGER_STATES}`)}>
        <NoteIcon className="w-3 h-3 shrink-0" />
        <span className="flex-1 min-w-0 truncate">{choices.find((c) => c.id === value)?.name}</span>
        <ChevronDown className={`w-3 h-3 shrink-0 text-fg-faint transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && place && createPortal(
        <div ref={panelRef} className="layer-surface fixed flex flex-col overflow-hidden" style={{ ...place, zIndex: POPOVER_Z }}>
          {notebooks.length > SEARCH_ABOVE && (
            <div data-search-list className="p-2 pb-0"><SearchFilterPill value={query} onChange={setQuery} placeholder="Search notebooks…" inputAriaLabel="Search notebooks" /></div>
          )}
          <div ref={listRef} className="scroll-mask flex-1 min-h-0 overflow-y-auto overflow-x-hidden touch-pan-y px-2 py-1.5">
            {shown.length === 0 && <p className="px-3 py-4 text-sm text-fg text-center">No notebooks match “{query.trim()}”.</p>}
            {shown.map((c) => (
              <button key={c.id ?? 'none'} type="button" aria-pressed={c.id === value} style={PICKER_ROW}
                onClick={() => { onChange(c.id); setOpen(false); fieldRef.current?.focus(); }}
                className={`w-full flex items-center gap-2 px-2 py-2 text-left text-xs transition-colors ${c.id === value ? 'bg-inset text-fg font-medium' : 'text-fg-2 hover:bg-inset/60'}`}>
                <NoteIcon className="w-3.25 h-3.25 shrink-0" />
                <span className="min-w-0 truncate">{c.name}</span>
              </button>
            ))}
          </div>
          <button type="button" onClick={() => { setOpen(false); onManage(); }}
            className="relative shrink-0 px-2.5 py-2 text-xs text-center text-fg-dim hover:bg-inset hover:text-fg transition-colors">
            <span aria-hidden className="absolute inset-x-4 top-0 border-t border-edge-card" style={FOOT_LINE} />
            Manage notebooks…
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

export interface Notebook { id: string; name: string; description: string; notes: number }

/** The jump popup: a title and ×, then the search box when there are more than five, then the list. The grey highlight
 *  rests on the current one and follows the pointer or arrow keys. */
export function NotebookPicker({ notebooks, currentId, onPick, onRemove, onAdd, onClose }: {
  notebooks: Notebook[]; currentId: string; onPick: (id: string) => void; onRemove: (id: string) => void; onAdd: () => void; onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  // Counts every notebook, not the matches, so the box stays while someone types.
  const hasSearch = notebooks.length > SEARCH_ABOVE;
  // Removing a notebook can take the box away with words still in it.
  const query = hasSearch ? typed : '';
  const narrow = useNarrowViewport();
  const listRef = useScrollFade<HTMLDivElement>();
  const searchRef = useRef<HTMLDivElement>(null);
  useEscClose(true, onClose);
  // The list takes the keys when there is no box. Not the box on touch: the keyboard would cover the list.
  useEffect(() => {
    if (!hasSearch) listRef.current?.focus();
    else if (!prefersTouchInput()) searchRef.current?.querySelector('input')?.focus();
  }, [hasSearch, listRef]);

  const shown = notebooks.filter((n) => n.name.toLowerCase().includes(query.trim().toLowerCase()));
  const rest = query.trim() ? 0 : Math.max(0, shown.findIndex((n) => n.id === currentId));
  const [moved, setMoved] = useState<number | null>(null);
  const lit = Math.min(moved ?? rest, shown.length - 1);
  const move = (to: number) => {
    setMoved(to);
    listRef.current?.children[to]?.scrollIntoView?.({ block: 'nearest' });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(Math.min(lit + 1, shown.length - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); move(Math.max(lit - 1, 0)); }
    // A focused row or bin acts on its own Enter.
    if (e.key === 'Enter' && shown[lit] && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); onPick(shown[lit].id); }
  };

  return (
    <>
      <Scrim layer={2} onClick={onClose} />
      <OverlayPanel layer={2} role="dialog" aria-modal={true} aria-label="Your notebooks"
        className="fixed left-1/2 top-[15%] -translate-x-1/2 w-[min(640px,92vw)] max-h-[calc(85vh-0.5rem)] flex flex-col">
        {/* The title row Dialog draws, by hand: this popup keeps its own panel, so the list can run to its edges. */}
        <div className={`dialog-header flex items-center justify-between shrink-0 ${narrow ? 'min-h-12 px-3 py-2' : 'min-h-14 px-4 py-3'}`}>
          <h2 className="min-w-0 text-base font-semibold text-fg truncate">Your notebooks</h2>
          <CloseButton label="Close Your notebooks" onClick={onClose} />
        </div>
        {hasSearch && (
          <div data-search-list className="shrink-0 p-2 pb-0" onKeyDown={onKeyDown}>
            <SearchFilterPill ref={searchRef} value={query} onChange={(q) => { setTyped(q); setMoved(null); }} placeholder="Jump to notebook…" inputAriaLabel="Jump to notebook" />
          </div>
        )}
        <div className={`px-4 ${hasSearch ? 'pt-2' : narrow ? 'pt-3' : 'pt-4'}`}><SectionLabel>Recent</SectionLabel></div>
        <div ref={listRef} tabIndex={-1} onKeyDown={onKeyDown} className="outline-none scroll-mask overflow-y-auto scrollbar-none p-2 min-h-0 max-h-[50vh] flex flex-col gap-0.5" onMouseLeave={() => setMoved(null)}>
          {shown.length === 0 && <div className="px-2 py-4 text-sm-tight text-fg-muted">No notebooks match “{query.trim()}”.</div>}
          {shown.map((n, i) => (
            <div key={n.id} onMouseMove={() => setMoved(i)} style={PICKER_ROW}
              className={`flex items-center transition-colors ${i === lit ? 'bg-inset' : ''}`}>
              <button type="button" aria-current={n.id === currentId ? 'true' : undefined} onClick={() => onPick(n.id)}
                className="flex-1 min-w-0 flex items-center gap-2.5 px-2 py-2 text-left">
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-medium text-fg truncate">{n.name}</span>
                  <span className="block text-2xs text-fg-muted truncate">{n.description}</span>
                </span>
                <span className="shrink-0 text-2xs text-fg-muted"><b className="font-semibold text-fg-2">{n.notes}</b> {n.notes === 1 ? 'note' : 'notes'}</span>
              </button>
              <Button variant="ghost" size="icon" aria-label={`Remove ${n.name}`} onClick={() => onRemove(n.id)}
                className={`shrink-0 mr-1 hover:text-destructive-fg pointer-coarse:inline-flex ${i === moved ? 'inline-flex' : 'hidden'}`}><TrashIcon size={14} /></Button>
            </div>
          ))}
        </div>
        <button type="button" onClick={onAdd}
          className="relative shrink-0 flex items-center justify-center px-4 py-3 text-sm-tight text-fg-2 hover:bg-inset hover:text-fg transition-colors rounded-b-[inherit]">
          <span aria-hidden className="absolute inset-x-4 top-0 border-t border-edge-card" style={FOOT_LINE} />
          Add a notebook
        </button>
      </OverlayPanel>
    </>
  );
}
