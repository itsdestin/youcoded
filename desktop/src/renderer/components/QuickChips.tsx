import { fingerSized } from '../device';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import React, { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useSkills } from '../state/skill-context';
import type { ChipConfig } from '../../shared/types';
import { Button, CARD_LEVEL_1, Dialog, ErrorState, FieldError, InputGroup, SectionLabel, SettingRow, TextInput, Textarea, Toggle } from './ui';
import { useScrollFade } from '../hooks/useScrollFade';
import { useEscClose } from '../hooks/use-esc-close';
import { useScreenOpen } from '../shoot-mode';
import { EditPencilButton, PencilIcon } from './EditPencilButton';

export interface QuickChip {
  label: string;
  prompt: string;
}

interface Props {
  /** `pointerType` says how the tap was made: 'touch' / 'pen' / 'mouse', or '' for the keyboard. */
  onChipTap: (chip: QuickChip, pointerType?: string) => void;
}

export default function QuickChips({ onChipTap }: Props) {
  const { chips, setChips, installed } = useSkills();
  const [editorOpen, setEditorOpen] = useState(false);
  // photo-only build: `shoot` opens it by name.
  const [screenSub, setScreenSub] = useState<string | undefined>();
  useScreenOpen('chat/quick-chips', (sub) => { setEditorOpen(true); setScreenSub(sub); }, ['edit', 'add']);

  // No hardcoded fallback: it would show chips the editor can't see. Hidden chips stay saved.
  const displayChips: QuickChip[] = chips.filter(c => !c.hidden).map(c => ({ label: c.label, prompt: c.prompt }));

  // The popup's <Scrim> handles outside clicks.

  // Escape goes through the useEscClose LIFO stack.
  const handleEditorClose = useCallback(() => setEditorOpen(false), [setEditorOpen]);
  useEscClose(editorOpen, handleEditorClose);

  // Phone layout: compact row, chips and pills both 24px.
  const compactRow = usePhoneLayout();
  const android = fingerSized() && !compactRow;
  const chipHeight = android ? 'h-8' : 'h-6';
  const lastDown = useRef<{ type: string; at: number; upAt?: number } | null>(null);

  return (
    // select-none: chrome, not copyable.
    <div className="relative select-none">
      <div className="flex gap-1 px-3 py-1 overflow-x-auto scrollbar-none items-center scroll-mask scroll-mask--chips">
        {displayChips.map((chip, i) => (
          <button
            key={`${i}-${chip.label}`}
            // Record the pointer type without window listeners: where click is a plain MouseEvent (older
            // iOS Safari, Firefox) pointerdown/touchstart tells it; neither means keyboard.
            onPointerDown={(e) => { lastDown.current = { type: e.pointerType, at: Date.now() }; }}
            onTouchStart={() => { lastDown.current = { type: 'touch', at: Date.now() }; }}
            // A cancelled press (scroll/drag) is forgotten. After lift it counts only briefly. Not
            // pointerleave: touch fires it just before its own click.
            onPointerUp={() => { if (lastDown.current) lastDown.current.upAt = Date.now(); }}
            onTouchEnd={() => { if (lastDown.current) lastDown.current.upAt = Date.now(); }}
            onPointerCancel={() => { lastDown.current = null; }}
            onTouchCancel={() => { lastDown.current = null; }}
            onClick={(e) => {
              const own = (e.nativeEvent as PointerEvent).pointerType;
              const d = lastDown.current;
              lastDown.current = null; // a later keyboard click must not read this touch
              const fresh = d && (d.upAt ? Date.now() - d.upAt < 600 : Date.now() - d.at < 1500);
              onChipTap(chip, own || (fresh ? d!.type : ''));
            }}
            // `quick-chip`: hook for float chrome (globals.css).
            className={`quick-chip shrink-0 ${chipHeight} px-2.5 rounded-md bg-panel border border-edge-dim text-2xs text-fg-2 hover:bg-inset hover:text-fg transition-colors`}
          >
            {chip.label}
          </button>
        ))}

        {/* `quick-chip-edit`: float chrome gives it the chips' surface. */}
        <EditPencilButton label="Edit quick chips" onClick={() => setEditorOpen(!editorOpen)} className="quick-chip-edit" small={compactRow} />
      </div>

      {/* Chip editor: centered L2 modal. */}
      <ChipEditorPopup
        open={editorOpen}
        chips={chips}
        setChips={setChips}
        installed={installed}
        screenSub={screenSub}
        onClose={() => setEditorOpen(false)}
      />
    </div>
  );
}

// ── Chip Editor Popup ──────────────────────────────────────────────────────
//
// Two shelves ("Shown above the message box" / "Set aside") with drag between them; the pencil
// opens an edit page in the same popup. It follows the Tags card's edit box: one card, titled
// fields, Save never greys out (error under the empty box), Remove confirms in place.

interface ChipEditorProps {
  open: boolean;
  chips: ChipConfig[];
  setChips: (chips: ChipConfig[]) => Promise<void>;
  installed: import('../../shared/types').SkillEntry[];
  /** Photo-only build: page `shoot` asked for. */
  screenSub?: string;
  onClose: () => void;
}

// WHY `id` beside the place: the list can change under an open editor (a chip arriving from another device), and Save must still change the chip that was opened.
type View = { kind: 'list' } | { kind: 'edit'; idx: number; id: string } | { kind: 'add' };
const chipKey = (c: ChipConfig): string => c.skillId ?? c.label;

const MAX_CHIPS = 10;

function ChipEditorPopup({ open, chips, setChips, installed, screenSub, onClose }: ChipEditorProps) {
  const [view, setView] = useState<View>({ kind: 'list' });
  const [label, setLabel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [shown, setShown] = useState(true);
  // Above the early return so hook order never changes.
  const [newName, setNewName] = useState('');
  // Save/Add pressed with a box empty.
  const [tried, setTried] = useState(false);
  // Remove asks first, in place.
  const [confirmRemove, setConfirmRemove] = useState(false);
  // The change that could not be saved, and where it came from.
  const [failed, setFailed] = useState<{ next: ChipConfig[]; fromForm: boolean } | null>(null);
  const toList = useCallback(() => { setFailed(null); setView({ kind: 'list' }); }, []);
  useEffect(() => { if (!open) setFailed(null); }, [open]); // an old failure does not greet the next opening
  // Every write: the page stays where it is until the save has really happened.
  const commit = useCallback(async (next: ChipConfig[], fromForm = false) => {
    setFailed(null);
    try { await setChips(next); toList(); }
    catch (err) { console.error('Saving quick chips failed:', err); setFailed({ next, fromForm }); }
  }, [setChips, toList]);

  const beginEdit = useCallback((idx: number) => {
    const chip = chips[idx];
    if (!chip) return;
    setLabel(chip.label); setPrompt(chip.prompt); setShown(!chip.hidden);
    setTried(false); setConfirmRemove(false); setFailed(null);
    setView({ kind: 'edit', idx, id: chipKey(chip) });
  }, [chips]);
  // `name` carries what was typed in "Add a chip".
  const beginAdd = useCallback((name = '') => {
    setLabel(name); setPrompt(''); setShown(true);
    setTried(false); setConfirmRemove(false); setFailed(null);
    setView({ kind: 'add' });
  }, []);

  const canSave = !!label.trim() && !!prompt.trim();
  const save = useCallback(() => {
    setTried(true);
    if (!canSave) return;
    const fields = { label: label.trim(), prompt: prompt.trim(), hidden: shown ? undefined : true };
    if (view.kind === 'edit') {
      // Spread keeps skillId: uninstall cascade matches on it.
      const at = chips.findIndex((c) => chipKey(c) === view.id);
      // gone meanwhile (removed on another device): what the person wrote is kept as a chip, if there is room
      if (at >= 0) void commit(chips.map((c, i) => (i === at ? clean({ ...c, ...fields }) : c)), true);
      else if (chips.length < MAX_CHIPS) void commit([...chips, clean(fields)], true);
      else toList();
    } else if (view.kind === 'add' && chips.length < MAX_CHIPS) {
      void commit([...chips, clean(fields)], true);
    } else toList();
  }, [canSave, label, prompt, shown, view, chips, commit, toList]);

  const remove = useCallback((idx: number) => {
    void commit(chips.filter((_, i) => i !== idx));
  }, [chips, commit]);

  const addFromSkill = useCallback((skill: import('../../shared/types').SkillEntry) => {
    if (chips.length >= MAX_CHIPS) return;
    void commit([...chips, { skillId: skill.id, label: skill.displayName || skill.id, prompt: skill.prompt || `/${skill.id}` }]);
  }, [chips, commit]);

  // Skills not already on a chip.
  const chipSkillIds = useMemo(() => new Set(chips.map(c => c.skillId).filter(Boolean)), [chips]);
  const availableSkills = useMemo(() => installed.filter(s => !chipSkillIds.has(s.id)), [installed, chipSkillIds]);
  const skillPickerRef = useScrollFade<HTMLDivElement>();

  // Photo-only build: open the requested page once chips load.
  useEffect(() => {
    if (screenSub === 'edit' && chips.length > 1) beginEdit(1);
    else if (screenSub === 'add') beginAdd();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per request
  }, [screenSub, chips.length > 1]);

  // Esc closes from any page (the Dialog owns it).

  const drag = useChipDrag(chips, commit);

  if (!open) return null;

  // Try again from a form saves what the form holds now, not what it held when it failed.
  const error = failed && (
    <ErrorState message="Couldn't save your quick chips." onRetry={failed.fromForm ? save : () => void commit(failed.next)} />
  );

  if (view.kind !== 'list') {
    const editing = view.kind === 'edit' ? chips.find((c) => chipKey(c) === view.id) ?? null : null;
    return createPortal(
      <Dialog screen={view.kind === 'edit' ? 'chat/quick-chips/edit' : 'chat/quick-chips/add'} open onClose={onClose}
        onBack={toList} title={editing ? `Edit “${editing.label}”` : view.kind === 'edit' ? 'Edit chip' : 'Add a chip'} size="panel">
        {/* One card: titled fields, switch, buttons. */}
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-fg">Name</div>
            <TextInput size="sm" value={label} onChange={(e) => setLabel(e.target.value.slice(0, 20))}
              placeholder="Up to 20 characters" aria-label="Chip name" className="w-full" autoFocus />
            {tried && !label.trim() && <FieldError>Give the chip a name first.</FieldError>}
          </div>
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-fg">Message</div>
            <Textarea size="sm" value={prompt} onChange={(e) => setPrompt(e.target.value.slice(0, 500))}
              placeholder="What the chip sends" rows={3} aria-label="Chip message" className="w-full" />
            {tried && !prompt.trim() && <FieldError>Write what the chip sends first.</FieldError>}
          </div>
          <SettingRow header variant="item" title="Show above the message box" description="Off keeps it here, set aside"
            control={<Toggle checked={shown} onChange={setShown} aria-label="Show above the message box" />} />
          {error}
          {view.kind === 'edit' && confirmRemove ? (
            // Destructive confirm: red button takes Save's place.
            <div className="flex items-center gap-2">
              <span className="flex-1 text-xs text-fg-2">Remove “{editing?.label}” from your quick chips?</span>
              <Button variant="secondary" size="sm" onClick={() => setConfirmRemove(false)}>Keep it</Button>
              <Button variant="danger" size="sm" onClick={() => remove(chips.findIndex((c) => chipKey(c) === view.id))}>Remove</Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {view.kind === 'edit' && <Button variant="danger" size="sm" onClick={() => setConfirmRemove(true)}>Remove</Button>}
              <span className="flex-1" />
              <Button variant="secondary" size="sm" onClick={toList}>Cancel</Button>
              <Button size="sm" onClick={save}>{view.kind === 'edit' ? 'Save' : 'Add'}</Button>
            </div>
          )}
        </div>
        {view.kind === 'add' && availableSkills.length > 0 && (
          <section>
            <SectionLabel className="mb-2">Or use an installed skill</SectionLabel>
            {/* Two boxes: the fade is a mask and would fade the card's own border. */}
            <div className={`${CARD_LEVEL_1} overflow-hidden`}>
              <div ref={skillPickerRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none max-h-40 p-1">
                {availableSkills.map(skill => (
                  <button key={skill.id} type="button" onClick={() => addFromSkill(skill)}
                    className="w-full text-left px-2 py-1.5 text-xs text-fg-2 hover:text-fg hover:bg-inset rounded-sm transition-colors">
                    {skill.displayName || skill.id}
                  </button>
                ))}
              </div>
            </div>
          </section>
        )}
      </Dialog>,
      document.body,
    );
  }

  const shelf = (hidden: boolean) => chips.map((c, i) => ({ c, i })).filter(({ c }) => !!c.hidden === hidden);
  const renderShelf = (hidden: boolean, title: string, empty: string, foot?: React.ReactNode) => {
    const items = shelf(hidden);
    // "Add a chip" box in the shown shelf (like Add a tag); Enter opens the add page with the name.
    const add = !hidden ? (
      <div className="space-y-2">
        <label className="block text-xs font-medium text-fg-2" htmlFor="quick-chip-new">Add a chip</label>
        <InputGroup size="sm">
          <InputGroup.Field id="quick-chip-new" value={newName} maxLength={20} disabled={chips.length >= MAX_CHIPS}
            placeholder={chips.length >= MAX_CHIPS ? `You have the most chips (${MAX_CHIPS})` : 'Type a name, then press Enter'}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); beginAdd(newName.trim()); setNewName(''); } }} />
        </InputGroup>
      </div>
    ) : null;
    return (
      <section>
        <SectionLabel className="mb-2">{title}</SectionLabel>
        <div data-shelf={hidden ? 'aside' : 'shown'}
          className={`${CARD_LEVEL_1} p-3 space-y-2.5 min-h-12 transition-colors ${drag.overShelf === (hidden ? 'aside' : 'shown') ? 'border-accent' : ''}`}>
          <div className="flex flex-wrap items-center gap-1.5">
            {/* text-xs like the Tags card's empty line. */}
            {items.length === 0 && <span className="text-xs text-fg-muted">{empty}</span>}
            {items.map(({ c, i }) => (
              <span key={i} data-chip-idx={i}
                onPointerDown={(e) => drag.down(e, i)} onPointerMove={drag.move} onPointerUp={drag.up} onPointerCancel={drag.up}
                // Pencil always shown: a hover-only one leaves an uneven gap.
                className={`group/chip h-6.5 pl-2.5 pr-1 rounded-full bg-inset border inline-flex items-center gap-1 text-xs select-none touch-none cursor-grab transition-opacity ${
                  hidden ? 'border-dashed border-edge-dim text-fg-muted' : 'border-edge-dim text-fg-2'} ${drag.dragIdx === i ? 'opacity-30' : ''}`}>
                {c.label}
                <button type="button" aria-label={`Edit ${c.label}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => { e.stopPropagation(); if (!drag.suppressClick.current) beginEdit(i); }}
                  className="w-5 h-5 rounded-full flex items-center justify-center text-fg-muted hover:text-fg hover:bg-edge transition-colors">
                  <PencilIcon size={9} />
                </button>
              </span>
            ))}
          </div>
          {add}
          {/* How-to line under the box. */}
          {foot}
        </div>
      </section>
    );
  };

  return createPortal(
    <>
      <Dialog screen="chat/quick-chips" open onClose={onClose} title="Edit quick chips" size="panel">
        {renderShelf(false, 'Shown above the message box', 'Drag a chip here to show it', (
          <p className="text-xs text-fg-muted leading-relaxed">
            Drag a chip between the two shelves to show or hide it, or along a shelf to reorder. The pencil on a chip edits it.
            {chips.length >= MAX_CHIPS && ` You have the most chips (${MAX_CHIPS}); remove one to add another.`}
          </p>
        ))}
        {renderShelf(true, 'Set aside', 'Drag a chip here to keep it without showing it')}
        {error}
      </Dialog>
      {drag.ghost && (
        <div className="fixed z-[9999] pointer-events-none rounded-md px-2.5 h-7 inline-flex items-center bg-inset border border-edge shadow-lg shadow-black/40 text-2xs font-medium text-fg"
          style={{ left: drag.ghost.x, top: drag.ghost.y, transform: 'translate(-50%, -50%) scale(1.05)' }}>
          {drag.ghost.label}
        </div>
      )}
    </>,
    document.body,
  );
}

/** Drop `hidden` when false so shown chips store unchanged. */
function clean(c: ChipConfig): ChipConfig {
  const { hidden, ...rest } = c;
  return hidden ? { ...rest, hidden: true } : rest;
}

/** Pointer drag across the shelves; under 5px is a click. Drop on a chip lands before/after it,
 *  on empty shelf space at the end. */
function useChipDrag(chips: ChipConfig[], setChips: (c: ChipConfig[]) => Promise<void>) {
  const origin = useRef<{ x: number; y: number; idx: number } | null>(null);
  const suppressClick = useRef(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [ghost, setGhost] = useState<{ x: number; y: number; label: string } | null>(null);
  const [overShelf, setOverShelf] = useState<'shown' | 'aside' | null>(null);

  const hit = (x: number, y: number) => {
    const el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    const chipEl = el?.closest<HTMLElement>('[data-chip-idx]') ?? null;
    const shelfEl = el?.closest<HTMLElement>('[data-shelf]') ?? null;
    return { chipEl, shelf: (shelfEl?.dataset.shelf as 'shown' | 'aside' | undefined) ?? null };
  };

  const down = (e: React.PointerEvent, idx: number) => {
    if (e.button !== 0) return;
    origin.current = { x: e.clientX, y: e.clientY, idx };
    suppressClick.current = false;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const o = origin.current;
    if (!o) return;
    if (dragIdx === null) {
      if (Math.abs(e.clientX - o.x) < 5 && Math.abs(e.clientY - o.y) < 5) return;
      setDragIdx(o.idx);
      suppressClick.current = true;
    }
    setGhost({ x: e.clientX, y: e.clientY, label: chips[o.idx]?.label ?? '' });
    setOverShelf(hit(e.clientX, e.clientY).shelf);
  };
  const up = (e: React.PointerEvent) => {
    const o = origin.current;
    origin.current = null;
    const wasDragging = dragIdx !== null;
    setDragIdx(null); setGhost(null); setOverShelf(null);
    if (!o || !wasDragging) return;
    const { chipEl, shelf } = hit(e.clientX, e.clientY);
    if (!shelf) return;
    // Dropping a chip on itself is no move (else it jumps to the end).
    if (chipEl && parseInt(chipEl.dataset.chipIdx!, 10) === o.idx) return;
    const moving = { ...chips[o.idx], hidden: shelf === 'aside' };
    const rest = chips.filter((_, i) => i !== o.idx);
    let at = rest.length;
    if (chipEl) {
      const target = parseInt(chipEl.dataset.chipIdx!, 10);
      if (target !== o.idx) {
        const r = chipEl.getBoundingClientRect();
        const after = e.clientX > r.left + r.width / 2;
        const t = rest.indexOf(chips[target]);
        at = after ? t + 1 : t;
      }
    }
    rest.splice(at, 0, clean(moving));
    setChips(rest);
  };
  return { down, move, up, dragIdx, ghost, overShelf, suppressClick };
}
