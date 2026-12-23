// Session details: name, note, tags and Pin/Complete, the one editor every surface uses (the
// close prompt composes the exported cards). A surface whose header shows the name passes no `name`.
import { useMemo, useState, type ReactNode, useRef } from 'react';
import { useEscClose } from '../../hooks/use-esc-close';
import type { TagRecord } from '../../../shared/tags';
import { DEFAULT_TAG_COLOR } from '../../../shared/tags';
import type { TagRegistryApi } from '../../hooks/useTagRegistry';
import { formatFullDateTime } from '../../utils/format-time';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, ErrorState, FieldError, InputGroup, SectionLabel, SettingRow, Textarea, Toggle } from '../ui';
import { ChipAction, TagWord, mix } from './TagChip';
import { NewTagFields, TagFields } from './TagCloud';
import { PinIcon } from './PinIcon';
import { Tooltip } from '../ui';
import { SaveChatCard, type SaveChatTarget } from './SaveChatCard';

type Props = {
  /** Renamed on click; omit where the surface already shows it. */
  name?: string;
  onRename?: () => void;
  note: string;
  onNote: (text: string) => void;
  registry: TagRegistryApi;
  appliedIds: Set<string>;
  onToggleTag: (id: string, next: boolean) => void;
  pin: { pinned: boolean; onPin: (next: boolean) => void };
  complete: { done: boolean; onComplete: (next: boolean) => void };
  /** The chat behind these details, for "Save as document". */
  chat?: SaveChatTarget & { title?: string };
  /** A past conversation's last activity, shown exactly: a phone has no hover to ask the card for it. */
  lastActive?: number | string;
};

export function SessionDetails(p: Props) {
  return (
    <div className="flex flex-col gap-4">
      <SessionHeaderCard name={p.name} onRename={p.onRename} note={p.note} onNote={p.onNote} lastActive={p.lastActive} />
      <SessionTagsCard {...p} />
      <SessionListsCard pin={p.pin} complete={p.complete} />
      {p.chat && <SaveChatCard key={p.chat.sessionId} chat={p.chat} title={p.chat.title ?? p.name ?? 'Chat'} />}
    </div>
  );
}

/**
 * Pin to top and Mark complete in one labelled card: both change how the session shows in your
 * lists. Completing an OPEN session is safe (Resume never lists open ones and nothing else reads
 * the flag). Say "resumable": only Resume sorts pinned first. Hint wording is the owner's.
 */
export function SessionListsCard({ pin, complete }: Pick<Props, 'pin' | 'complete'>) {
  return (
    <section>
      <SectionLabel className="mb-2">In your lists</SectionLabel>
      <div className={`${CARD_LEVEL_1} px-3 py-1`}>
        <SettingRow header variant="item" title="Pin to top" icon={<PinIcon className="w-3.5 h-3.5 text-fg-muted" />}
          description="Keeps this session at the top of your resumable sessions list"
          control={<Toggle checked={pin.pinned} onChange={pin.onPin} aria-label="Pin to top" />} />
        <SettingRow header variant="item" title="Mark complete"
          description="Hides this session from your resumable sessions list"
          icon={<CompleteGlyph done={complete.done} className={`w-3.5 h-3.5 transition-colors ${complete.done ? 'text-accent' : 'text-fg-muted'}`} />}
          control={<Toggle checked={complete.done} onChange={complete.onComplete} aria-label="Mark complete" />} />
      </div>
    </section>
  );
}

/** The check knocks out with var(--canvas), never white, for dark themes. */
function CompleteGlyph({ done, className = '' }: { done: boolean; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" fill={done ? 'currentColor' : 'none'} />
      <path d="M8 12.5l2.5 2.5L16 9.5" stroke={done ? 'var(--canvas)' : 'currentColor'} />
    </svg>
  );
}

/**
 * The project card's title recipe. Without `onNote` the name shows alone, so nothing suggests
 * an unreadable note is empty or editable.
 */
export function SessionHeaderCard({ name, onRename, note, onNote, children, lastActive }: { name?: string; onRename?: () => void; note: string; onNote?: (t: string) => void; children?: ReactNode; lastActive?: number | string }) {
  const when = formatFullDateTime(lastActive);
  return (
    <div className={`${CARD_LEVEL_1} p-4`}>
      <NoteBlock name={name} onRename={onRename} note={note} onNote={onNote} />
      {when && <div className="mt-2 text-xs text-fg-muted">Last active {when}</div>}
      {/* A notice about this session sits inside its card. */}
      {children && <div className="mt-3 space-y-2">{children}</div>}
    </div>
  );
}

/** No card of its own, so a sheet can place it. */
function NoteBlock({ name, onRename, note, onNote, hang = true }: { name?: string; onRename?: () => void; note: string; onNote?: (t: string) => void; hang?: boolean }) {
  // The read note hangs into the margin so its words line up with the name.
  const ml = hang ? '-ml-2.5' : '';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note);
  const fit = (el: HTMLTextAreaElement | null) => { if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; } };
  const top = name !== undefined ? 'mt-1.5' : '';
  // Escape drops the edit, not the whole popup; the ref stops the closing field's blur saving it.
  const dropped = useRef(false);
  useEscClose(editing, () => { dropped.current = true; setDraft(note); setEditing(false); });
  const commit = () => { if (dropped.current) return; setEditing(false); if (onNote && draft.trim() !== note.trim()) onNote(draft.trim()); };
  return (
    <div>
      {name !== undefined && !onRename && <div className="text-lg font-semibold text-fg leading-tight break-words">{name}</div>}
      {name !== undefined && onRename && <div><button type="button" onClick={onRename} aria-label={`Rename ${name}`}
        className="group inline-flex max-w-full items-start gap-1.5 -ml-1 px-1 py-0.5 rounded-md text-left hover:bg-inset transition-colors">
        <span className="text-lg font-semibold text-fg leading-tight break-words underline decoration-dotted decoration-fg-muted underline-offset-[3px]">{name}</span>
        <svg className="w-3.5 h-3.5 mt-1 shrink-0 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      </button></div>}
      {!onNote ? null : editing ? (
        // The standard multi-line field, growing with the note.
        <Textarea ref={fit} rows={3} autoFocus value={draft} aria-label="Note"
          placeholder="A note for later — shows under All sessions"
          className={`${top} w-full min-h-20 overflow-hidden`}
          onChange={(e) => { setDraft(e.target.value); fit(e.currentTarget); }}
          onBlur={commit} />
      ) : note ? (
        <Tooltip text="Edit note">
          <button type="button" onClick={() => { dropped.current = false; setDraft(note); setEditing(true); }}
            className={`${top} block w-full text-left rounded-lg border border-transparent ${ml} px-2.5 py-1.5 hover:bg-inset transition-colors`}>
            <span className="text-sm italic text-fg-dim whitespace-pre-wrap break-words">“{note}”</span>
          </button>
        </Tooltip>
      ) : (
        <div><button type="button" onClick={() => { dropped.current = false; setDraft(''); setEditing(true); }}
          className={`${top} w-full flex items-center justify-center gap-1 rounded-md border border-dashed border-edge-dim px-2 py-1.5 text-xs text-fg-muted hover:text-fg hover:border-edge hover:bg-inset transition-colors`}>
          <span aria-hidden className="text-sm leading-none">+</span>
          Add a note
        </button></div>
      )}
    </div>
  );
}

// Applied: tinted with a full edge. Not applied: grey outline. Archived: sunk, no edge.
function AppliedPill({ t, onEdit, onRemove, picked }: { t: TagRecord; onEdit: () => void; onRemove: () => void; picked: boolean }) {
  const c = mix(t.color);
  return (
    <span role="button" tabIndex={0} onClick={onEdit} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onEdit(); } }} aria-label={`Edit ${t.label}`} aria-pressed={picked}
      className={`shrink-0 inline-flex items-center gap-1.5 pl-1.5 pr-2 h-6.5 rounded-full border text-xs leading-none text-fg cursor-pointer ${picked ? 'ring-2 ring-accent ring-offset-1 ring-offset-inset' : ''}`}
      style={{ backgroundColor: `color-mix(in srgb, ${c} 25%, transparent)`, borderColor: `color-mix(in srgb, ${c} 60%, transparent)` }}>
      <TagWord label={t.label} size={16} iconStyle={{ color: c }} />
      <ChipAction kind="remove" label={t.label} onClick={onRemove} size="md" />
    </span>
  );
}
function OtherPill({ t, onEdit, onAdd, picked }: { t: TagRecord; onEdit: () => void; onAdd?: () => void; picked: boolean }) {
  const archived = !!t.archived;
  return (
    <span role="button" tabIndex={0} onClick={onEdit} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onEdit(); } }} aria-label={`Edit ${t.label}`} aria-pressed={picked}
      className={`shrink-0 inline-flex items-center gap-1 pl-1 ${onAdd ? 'pr-1' : 'pr-1.5'} h-4.5 rounded-full border text-2xs leading-none cursor-pointer transition-colors ${
        archived ? 'border-transparent bg-inset text-fg-faint' : 'border-edge-dim text-fg-2 hover:bg-inset'
      } ${picked ? 'ring-2 ring-accent ring-offset-1 ring-offset-inset' : ''}`}>
      <TagWord label={t.label} size={12} iconClass={archived ? 'text-fg-faint' : ''} iconStyle={archived ? undefined : { color: mix(t.color) }} />
      {onAdd && <ChipAction kind="add" label={t.label} onClick={onAdd} />}
    </span>
  );
}

function useTagEditor({ registry, appliedIds, onToggleTag }: TagsProps) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | 'new' | null>(null);
  const q = query.trim().toLowerCase();
  const applied = useMemo(() => registry.tags.filter((t) => appliedIds.has(t.id)), [registry.tags, appliedIds]);
  const others = useMemo(() => [
    ...registry.tags.filter((t) => !appliedIds.has(t.id) && !t.archived),
    ...registry.tags.filter((t) => !appliedIds.has(t.id) && t.archived),
  ].filter((t) => !q || t.label.toLowerCase().includes(q)), [registry.tags, appliedIds, q]);
  const canCreate = q.length > 0 && !registry.tags.some((t) => t.label.toLowerCase() === q && !t.archived);
  const create = async () => { const t = await registry.create(query.trim(), DEFAULT_TAG_COLOR); if (t) { onToggleTag(t.id, true); setQuery(''); } };
  const toggle = (id: string) => setPicked((p) => (p === id ? null : id));
  const editing = picked && picked !== 'new' ? registry.byId.get(picked) ?? null : null;

  const failed = registry.error && registry.tags.length === 0
    ? <ErrorState variant="inline" message={`Couldn't load your tags: ${registry.error}`} onRetry={registry.reload} />
    : null;
  // A failed refresh keeps the shown tags and says so.
  const stale = registry.error ? <FieldError>Couldn't refresh your tags — showing the last ones loaded.</FieldError> : null;

  const search = (
    <InputGroup size="sm">
      <InputGroup.Field aria-label="Search or create a tag" value={query} placeholder="Search or create a tag…"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && canCreate && !e.nativeEvent.isComposing) { e.preventDefault(); void create(); } }} /* IME */ />
      {canCreate && <Button size="sm" onClick={() => void create()}>Create</Button>}
    </InputGroup>
  );
  const otherCloud = (
    <div className="flex flex-wrap items-center gap-1">
      {others.map((t) => <OtherPill key={t.id} t={t} picked={picked === t.id} onEdit={() => toggle(t.id)} onAdd={t.archived ? undefined : () => onToggleTag(t.id, true)} />)}
      <button type="button" onClick={() => setPicked((p) => (p === 'new' ? null : 'new'))} aria-pressed={picked === 'new'}
        className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full border border-dashed text-2xs leading-none transition-colors ${picked === 'new' ? 'border-accent text-fg' : 'border-edge text-fg-2 hover:text-fg hover:bg-inset'}`}>
        <span className="tag-line tag-line--caps">+ New tag</span>
      </button>
    </div>
  );
  const editBox = (
    <>
      {picked === 'new' && (
        <div className={`${CARD_LEVEL_2} p-3 space-y-2`}>
          <div className="text-xs font-medium text-fg">New tag</div>
          <NewTagFields registry={registry} onDone={(id) => { if (id) onToggleTag(id, true); setPicked(null); }} onCancel={() => setPicked(null)} />
        </div>
      )}
      {editing && (
        <div className={`${CARD_LEVEL_2} p-3 space-y-2`}>
          <div className="text-xs font-medium text-fg">Edit “{editing.label}”</div>
          <TagFields key={editing.id} tag={editing} registry={registry} onClose={() => setPicked(null)} />
        </div>
      )}
    </>
  );
  const none = <span className="text-xs text-fg-muted">No tags on this session yet</span>;
  const appliedPills = (
    <div className="flex flex-wrap items-center gap-1.5">
      {applied.length ? applied.map((t) => <AppliedPill key={t.id} t={t} picked={picked === t.id} onEdit={() => toggle(t.id)} onRemove={() => onToggleTag(t.id, false)} />) : none}
    </div>
  );

  return { failed, stale, applied, appliedPills, search, otherCloud, editBox, openNew: () => setPicked('new') };
}

type TagsProps = Pick<Props, 'registry' | 'appliedIds' | 'onToggleTag'>;

function TagsBody({ t }: { t: ReturnType<typeof useTagEditor> }) {
  return (
    <>
      {t.stale}
      {t.appliedPills}
      <div className="space-y-2">
        <div className="text-xs font-medium text-fg-2">Add a tag</div>
        {t.search}
        {t.otherCloud}
      </div>
      {t.editBox}
    </>
  );
}

/** Also used by the close prompt. */
export function SessionTagsCard(p: TagsProps) {
  const t = useTagEditor(p);
  // A failed load replaces only the card; the label stays.
  return (
    <section>
      <SectionLabel className="mb-2">Tags</SectionLabel>
      {t.failed ?? (
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <TagsBody t={t} />
        </div>
      )}
    </section>
  );
}

