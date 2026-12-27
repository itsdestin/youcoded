/**
 * @name Menus and pick lists
 * @kind surface template
 * @job Picking one thing: a small menu under a button, a dropdown, or a list you search, with a grey highlight and a centered add row under a thin line at its foot.
 * @picture template/small-menu, template/dropdown, template/quick-picker
 * @instead The browser’s own dropdown, a hand-made popover, a last row that looks like one more choice, a black or outlined highlight in a list you search, a highlight squarer than its menu, or a titled popup around a picker
 * @surfaces marketplace/skills#account-menu, projects/switcher
 * @dont dont/menus-and-lists
 * @approved yes
 */
import '../../../components/ui/Dialog.css';
import { useEffect, useRef, useState } from 'react';
import { Button, CloseButton, Menu, MenuRadioItem, PillButton, SectionLabel, Select } from '../../../components/ui';
import { OverlayPanel, Scrim } from '../../../components/overlays/Overlay';
import { SearchIcon, TrashIcon } from '../../../components/project-view/icons';
import { useEscClose } from '../../../hooks/use-esc-close';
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

export interface Notebook { id: string; name: string; description: string; notes: number }

/** A list you search: jump to something by typing. The grey highlight rests on the current one and follows the pointer or arrow keys. */
export function NotebookPicker({ notebooks, currentId, onPick, onRemove, onAdd, onClose }: {
  notebooks: Notebook[]; currentId: string; onPick: (id: string) => void; onRemove: (id: string) => void; onAdd: () => void; onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const listRef = useScrollFade<HTMLDivElement>();
  const inputRef = useRef<HTMLInputElement>(null);
  useEscClose(true, onClose);
  useEffect(() => { if (!prefersTouchInput()) inputRef.current?.focus(); }, []);

  const shown = notebooks.filter((n) => n.name.toLowerCase().includes(query.trim().toLowerCase()));
  const rest = query.trim() ? 0 : Math.max(0, shown.findIndex((n) => n.id === currentId));
  const [moved, setMoved] = useState<number | null>(null);
  const lit = Math.min(moved ?? rest, shown.length - 1);
  const move = (to: number) => {
    setMoved(to);
    listRef.current?.children[to]?.scrollIntoView?.({ block: 'nearest' });
  };

  return (
    <>
      <Scrim layer={2} onClick={onClose} />
      <OverlayPanel layer={2} role="dialog" aria-modal={true} aria-label="Switch notebook"
        className="fixed left-1/2 top-[15%] -translate-x-1/2 w-[min(640px,92vw)] flex flex-col">
        <div className="dialog-header p-2.5 flex items-center gap-2">
          <span className="text-fg-muted pl-1"><SearchIcon size={17} /></span>
          <input ref={inputRef} type="text" value={query} placeholder="Jump to notebook…" aria-label="Jump to notebook"
            onChange={(e) => { setQuery(e.target.value); setMoved(null); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); move(Math.min(lit + 1, shown.length - 1)); }
              if (e.key === 'ArrowUp') { e.preventDefault(); move(Math.max(lit - 1, 0)); }
              if (e.key === 'Enter' && shown[lit]) { e.preventDefault(); onPick(shown[lit].id); }
            }}
            className="flex-1 min-w-0 bg-transparent outline-none text-base text-fg placeholder:text-fg-muted" />
          <CloseButton label="Close notebook picker" onClick={onClose} />
        </div>
        <div className="px-4 pt-2"><SectionLabel>Recent</SectionLabel></div>
        <div ref={listRef} className="scroll-mask overflow-y-auto scrollbar-none p-2 max-h-[50vh] flex flex-col gap-0.5" onMouseLeave={() => setMoved(null)}>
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
          className="relative flex items-center justify-center px-4 py-3 text-sm-tight text-fg-2 hover:bg-inset hover:text-fg transition-colors rounded-b-[inherit]">
          <span aria-hidden className="absolute inset-x-4 top-0 h-px" style={{ background: 'linear-gradient(to right, transparent, var(--edge-card) 8%, var(--edge-card) 92%, transparent)' }} />
          Add a notebook
        </button>
      </OverlayPanel>
    </>
  );
}
