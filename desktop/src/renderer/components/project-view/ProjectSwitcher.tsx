// ProjectSwitcher — the project jumper opened from the ProjectHero name: a search row, a list of
// projects, and an "Add a project" footer. The project you are in has no marker: the highlight
// rests on it, follows pointer or arrow keys, and returns when the pointer leaves (screen readers
// get aria-current). The remove bin shows only on a moved highlight (always on touch).
// Uses the popups' tapered divider (.dialog-header).
import '../ui/Dialog.css';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Scrim, OverlayPanel } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import type { CentralIndexProject } from '../../../shared/artifacts/types';
import { syncPillFor, findSpaceFor, type SyncStatusData } from '../sync-dot-state';
import { useScrollFade } from '../../hooks/useScrollFade';
import type { MeshOtherProject } from '../../../shared/mesh-devices-types';
import { awayDevice } from '../../state/away-projects';
import { pathKey, useSyncProblems } from '../../state/sync-problems';
import { projectProblems } from '../mesh/SyncProblems';
import { useCopyVersion, getCopy } from '../../state/project-copy';
import { BigEnd } from '../mesh/BigFile';
import { formatFileSize } from '../../../shared/remote-file-limits';
import { awayFile, awayWait, stopAway } from '../mesh/away-ring';

interface ProjectSwitcherProps {
  projects: CentralIndexProject[];
  activeId: string | null;
  onSelect: (project: CentralIndexProject) => void;
  onClose: () => void;
  onAddProject: () => void;
  // Opens the parent's confirm. Removing never deletes files; a synced project leaves every device.
  onDeleteProject?: (project: CentralIndexProject) => void;
  // null → syncSpaces unavailable (Android, older remote host): no sync pills.
  syncStatus?: SyncStatusData | null;
  // Counts are still being read: show none rather than a tracked-file number that then jumps.
  counting?: boolean;
  /** Projects only on the person's other devices, listed among these. `null` = not answered yet. */
  away?: MeshOtherProject[] | null;
  onOpenAway?: (project: MeshOtherProject) => void;
}

type Item = { local: CentralIndexProject; away?: undefined } | { away: MeshOtherProject; local?: undefined };

const keyOf = (x: Item): string => (x.local ? x.local.path : x.away.chatId);
const nameOf = (x: Item): string => (x.local ?? x.away).name;

/** All together, most recently used first; unknown goes last, in the order they came. */
function byLastUse(local: CentralIndexProject[], away: MeshOtherProject[]): Item[] {
  // a project whose folder is gone here is one row: this device's, which says where it is (matched by the folder main names for that project's id, never by name)
  const gone = new Set(local.filter((p) => p.missing).map((p) => pathKey(p.path)));
  const all: Item[] = [...local.map((p) => ({ local: p })), ...away.filter((p) => !(p.here && gone.has(pathKey(p.here)))).map((p) => ({ away: p }))];
  return all.sort((a, b) => ((b.local ?? b.away).usedAt ?? 0) - ((a.local ?? a.away).usedAt ?? 0));
}

/** Rows keep their places while the list is open; a copy that finishes (away row becomes a project here) keeps its slot. */
function holdPlaces(sorted: Item[], before: Array<{ key: string; name: string }>): Item[] {
  const left = new Set(sorted);
  const kept = before.map((was) => sorted.find((x) => keyOf(x) === was.key) ?? null);
  kept.forEach((x) => x && left.delete(x));
  before.forEach((was, i) => {
    if (kept[i]) return;
    const same = sorted.find((x) => left.has(x) && nameOf(x) === was.name);
    if (same) { kept[i] = same; left.delete(same); }
  });
  return [...kept.filter((x): x is Item => !!x), ...sorted.filter((x) => left.has(x))];
}

/** A row's numbers, the same words wherever the project is. */
function Counts({ files, more, chats, imported }: { files?: number; more?: boolean; chats?: number; imported?: number }) {
  const hasFiles = files !== undefined;
  return (
    <span data-counts="" className="shrink-0 whitespace-nowrap">
      {hasFiles && <><b className="font-semibold text-fg-2">{files.toLocaleString()}{more ? '+' : ''}</b> file{files === 1 ? '' : 's'}</>}
      {typeof chats === 'number' && (
        <>{hasFiles && ' · '}<b className="font-semibold text-fg-2">{chats}</b> chat{chats === 1 ? '' : 's'}</>
      )}
      {!!imported && (
        <> · <b className="font-semibold text-fg-2">{imported}</b> imported chat{imported === 1 ? '' : 's'}</>
      )}
    </span>
  );
}

// Shared glyphs — see ./icons.tsx.
import { SearchIcon, PlusIcon, TrashIcon } from './icons';
import { Button, CloseButton, Pill, SectionLabel } from '../ui';
import { ScreenMark } from '../../shoot-mode';
import { prefersTouchInput } from '../../utils/touch-input';
import { Tooltip } from '../ui';
import { useReach } from '../mesh/reach';

export function ProjectSwitcher({
  projects,
  activeId,
  onSelect,
  onClose,
  onAddProject,
  onDeleteProject,
  syncStatus,
  counting,
  away,
  onOpenAway,
}: ProjectSwitcherProps) {
  const { projects: troubled, deviceNames } = useSyncProblems();
  useCopyVersion(); // a copy's ring moves in its row
  const reach = useReach();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // The see-through .scroll-mask fade.
  const listRef = useRef<HTMLDivElement>(null);
  useScrollFade<HTMLDivElement>(listRef);

  // The input's onKeyDown only fires while focused, and clicking a row blurs it.
  useEscClose(true, onClose);

  // Focus by ref (autoFocus can race the overlay mount). Not on touch: the keyboard covers the list.
  useEffect(() => {
    if (prefersTouchInput()) return;  // already true in the phone app
    inputRef.current?.focus();
  }, []);

  const places = useRef<Array<{ key: string; name: string }>>([]);
  const ordered = useMemo(() => {
    const sorted = holdPlaces(byLastUse(projects, away ?? []), places.current);
    // nothing is held until the other devices have answered, or their rows would all arrive at the end
    if (away !== null) places.current = sorted.map((x) => ({ key: keyOf(x), name: nameOf(x) }));
    return sorted;
  }, [projects, away]);
  // Matches name or path, case-insensitive.
  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? ordered.filter((x) => nameOf(x).toLowerCase().includes(q) || !!x.local?.path.toLowerCase().includes(q)) : ordered;
  }, [query, ordered]);

    // The highlight rests on the project you are in, or the first match while searching.
  // arrow keys move it; leaving the list puts it back.
  const restIndex = useMemo(() => {
    if (query.trim()) return 0;
    const i = items.findIndex((x) => (x.local ? x.local.id : x.away.chatId) === activeId);
    return i >= 0 ? i : 0;
  }, [items, activeId, query]);
  const [highlightIndex, setHighlightIndex] = useState(restIndex);
  // The bin follows only a MOVED highlight, so "remove" never sits on the project you are in.
  const [moved, setMoved] = useState(false);
  useEffect(() => {
    setHighlightIndex(restIndex);
    setMoved(false);
  }, [restIndex, query]);

  // List keys only; useEscClose owns Escape.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') setMoved(true);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length === 0) return;
      setHighlightIndex((i) => Math.min(i + 1, items.length - 1));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length === 0) return;
      setHighlightIndex((i) => Math.max(i - 1, 0));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const sel = items[highlightIndex];
      if (sel?.local) onSelect(sel.local);
      else if (sel) onOpenAway?.(sel.away);
    }
  };

  return (
    <>
      <Scrim layer={2} onClick={onClose} />
      <OverlayPanel
        layer={2}
        role="dialog"
        aria-modal={true}
        aria-label="Switch project"
        className="fixed left-1/2 top-[15%] -translate-x-1/2 w-[min(640px,92vw)] flex flex-col"
      >
        <ScreenMark name="projects/switcher" />
        {/* The popups' tapered divider. */}
        <div className="dialog-header p-2.5 flex items-center gap-2">
          <span className="text-fg-muted pl-1">
            <SearchIcon size={17} />
          </span>
          <input
            ref={inputRef}
            type="text"
            placeholder="Jump to project…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            className="flex-1 bg-transparent outline-none text-base text-fg placeholder:text-fg-muted"
          />
          {/* The drawn ✕; Esc still closes. */}
          <CloseButton label="Close project switcher" onClick={onClose} />
        </div>

        {/* The design guide's section heading. */}
        <div className="px-2 pt-2">
          <div className="px-2">
            <SectionLabel>Recent</SectionLabel>
          </div>
        </div>

        <div
          ref={listRef}
          className="scroll-mask overflow-y-auto scrollbar-none p-2 max-h-[50vh] flex flex-col gap-0.5"
          onMouseLeave={() => { setHighlightIndex(restIndex); setMoved(false); }}
        >
          {items.length === 0 && (
            <div className="px-3 py-4 text-sm-tight text-fg-muted">
              No projects match “{query.trim()}”.
            </div>
          )}
          {items.map((item, i) => {
            const isHighlighted = i === highlightIndex;
            // Every row is two lines on the same columns: name | (bin) | chips, then folder | counts under the
            // chips. The middle and last columns are shared with the button so the bin can sit beside the chip.
            const rowClass = `relative grid grid-cols-[minmax(0,1fr)_auto_fit-content(70%)] rounded-md transition-colors border ${isHighlighted ? 'border-accent bg-inset' : 'border-transparent'}`;
            const buttonClass = 'col-span-3 col-start-1 row-start-1 grid grid-cols-subgrid content-start px-2 py-2 text-left';
            const rest = {
              onMouseEnter: () => { setHighlightIndex(i); setMoved(true); },
              onMouseMove: () => { if (!isHighlighted || !moved) { setHighlightIndex(i); setMoved(true); } },
            };
            if (item.away) {
              const a = item.away;
              const copy = getCopy(a.chatId);
              const coming = copy && copy.phase !== 'failed' && copy.phase !== 'stopped' && copy.phase !== 'done' ? copy : null;
              const offline = a.available || reach === 'starting' ? null : reach === 'known' ? 'Offline' : 'Waiting';
              const line = coming ? awayWait(coming) : offline;
              return (
                <div key={a.chatId} className={rowClass} {...rest}>
                  <button
                    type="button"
                    aria-label={[a.name, `Only on ${awayDevice(a)}`, offline].filter(Boolean).join(', ')}
                    data-project-row=""
                    className={buttonClass}
                    onClick={() => onOpenAway?.(a)}
                  >
                    <span className="col-span-3 grid grid-cols-subgrid items-center" data-centres-agree="project-row-status">
                      <span className="col-start-1 min-w-0 text-sm font-medium text-fg truncate">{a.name}</span>
                      <span className="col-start-3 min-w-0 flex justify-end gap-2 pl-2">
                        {copy?.phase === 'failed' && <Pill tone="danger" dot>Sync problem</Pill>}
                        <Pill tone="neutral" dot className="min-w-0 shrink!"><span className="truncate">Only on {awayDevice(a)}</span></Pill>
                      </span>
                    </span>
                    {/* Where a project here shows its counts. */}
                    <span className="col-span-3 flex justify-end min-h-[1lh] text-2xs text-fg-muted whitespace-nowrap">
                      {/* An older app sends no numbers: the size then, not a blank. */}
                      {coming ? null : offline ?? (a.files !== undefined ? <Counts files={a.files} more={a.more} chats={a.chats} />
                        : a.bytes !== null ? formatFileSize(a.bytes) : null)}
                    </span>
                  </button>
                  {coming && (
                    // Over the second line's right end (a button cannot hold a button); only the ring takes clicks.
                    <span className="absolute right-2 bottom-1.5 h-[1lh] flex items-center gap-2 text-2xs text-fg-muted whitespace-nowrap pointer-events-none">
                      {line}
                      <span className="flex pointer-events-auto"><BigEnd line file={awayFile(coming)} onStop={() => stopAway(coming)} /></span>
                    </span>
                  )}
                </div>
              );
            }
            const p = item.local;
            const isActive = p.id === activeId;
            // Synced display name wins.
            const space = findSpaceFor(p.path, syncStatus ?? null) as (ReturnType<typeof findSpaceFor> & { displayName?: string }) | null;
            const shown = space?.displayName || p.name;
            const desc = space?.description || p.description || null;
            // A missing folder outranks sync state.
            const there = p.missing ? away?.find((a) => a.here && pathKey(a.here) === pathKey(p.path)) : undefined;
            const plain = p.missing ? null : syncPillFor(p.path, syncStatus ?? null);
            // the same label the project's page shows: red when its own list says the person must act
            const trouble = plain && plain.short !== 'Sync paused' ? projectProblems(troubled, p.path, deviceNames) : null;
            const sync = trouble?.red ? { tone: 'danger' as const, short: 'Sync problem', detail: trouble.lines.join(' ') }
              : trouble?.behind ? { tone: 'neutral' as const, short: trouble.behind, detail: trouble.behind } : plain;
            const missingWords = there ? `Only on ${awayDevice(there)}` : 'Folder missing';
            const files = p.fileCount ?? p.stats.artifactCount;
            const imported = p.importedChatCount;
            // A folder holding only imported chats has none of its own: "0 chats" beside them would read as a failed import.
            const chats = imported && !p.conversationCount ? undefined : p.conversationCount;
            return (
              // The highlight outline sits on the wrapper so the bin is inside the row's box.
              // No CSS :hover look: a second source would light two rows after arrow keys.
              <div key={p.id} className={rowClass} {...rest}>
                <button
                  type="button"
                  aria-current={isActive ? 'true' : undefined}
                  // Short name for screen readers and saved click paths.
                  aria-label={[shown, p.missing ? missingWords : sync?.short].filter(Boolean).join(', ')}
                  data-project-row=""
                  className={buttonClass}
                  onClick={() => onSelect(p)}
                >
                  {/* No letter tile: the name leads the row. */}
                  <span className="col-span-3 grid grid-cols-subgrid items-center" data-centres-agree="project-row-status">
                    <span className="col-start-1 min-w-0 text-sm font-medium text-fg truncate">{shown}</span>
                    <span className="col-start-3 flex justify-end gap-2 pl-2">
                      {there && <Pill tone="neutral" dot className="min-w-0 shrink!"><span className="truncate">{missingWords}</span></Pill>}
                      {p.missing && !there && (
                        <Tooltip text="This folder isn't where it was — it was moved or deleted outside YouCoded.">
                          <span className="shrink-0 flex">
                            <Pill tone="warning" dot>Folder missing</Pill>
                          </span>
                        </Tooltip>
                      )}
                      {sync && (
                        <Tooltip text={sync.detail}>
                          <span className="shrink-0 flex">
                            <Pill tone={sync.tone} dot>{sync.short}</Pill>
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  </span>
                  {/* The counts sit under the chip; the folder is what shortens. */}
                  <span className="col-span-3 flex items-baseline gap-3 min-w-0 text-2xs text-fg-muted">
                    {there ? <span className="flex-1" /> : (
                      <Tooltip text={p.path}>
                        <span className="min-w-0 flex-1 block font-mono truncate">{p.path}</span>
                      </Tooltip>
                    )}
                    {there && typeof there.files === 'number' && <Counts files={there.files} more={there.more} chats={there.chats} />}
                    {!p.missing && !counting && (
                      <Counts files={p.filesUncounted ? undefined : files} more={p.fileCountTruncated} chats={chats} imported={imported} />
                    )}
                  </span>
                  {/* Description line, only when there is one. */}
                  {desc && (
                    <Tooltip text={desc}>
                      <span className="col-span-3 min-w-0 block text-2xs italic text-fg-dim truncate">
                        “{desc}”
                      </span>
                    </Tooltip>
                  )}
                </button>
                {onDeleteProject && (
                  // display:none until the highlight is moved here; always shown on touch. It sits left
                  // of the chip, so the chip and counts never move.
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${shown} from your projects`}
                    title="Remove from your projects"
                    className={`col-start-2 row-start-1 self-start mt-1 ml-1 z-10 w-7! h-7! hover:text-destructive-fg pointer-coarse:inline-flex ${isHighlighted && moved ? 'inline-flex' : 'hidden'}`}
                    onClick={(e) => { e.stopPropagation(); onDeleteProject(p); }}
                  >
                    <TrashIcon size={14} />
                  </Button>
                )}
              </div>
            );
          })}
        </div>

        {/* Add a project, under the same tapered divider. */}
        <button
          type="button"
          // Centred.
          className="relative flex items-center justify-center gap-2 px-4 py-3 text-sm-tight text-fg-2 hover:bg-inset hover:text-fg transition-colors rounded-b-[inherit]"
          onClick={onAddProject}
        >
          <span
            aria-hidden
            className="absolute inset-x-4 top-0 h-px"
            style={{ background: 'linear-gradient(to right, transparent, var(--edge-card) 8%, var(--edge-card) 92%, transparent)' }}
          />
          <PlusIcon size={15} />
          Add a project
        </button>
      </OverlayPanel>
    </>
  );
}
