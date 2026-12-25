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
import { awayDevices } from '../../state/away-projects';
import { useCopyVersion, getCopy } from '../../state/project-copy';
import { BigEnd } from '../mesh/BigFile';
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
  /** Projects only on the person's other devices, listed among these. `null` = not answered yet. */
  away?: MeshOtherProject[] | null;
  onOpenAway?: (project: MeshOtherProject) => void;
}

type Item = { local: CentralIndexProject; away?: undefined } | { away: MeshOtherProject; local?: undefined };

const keyOf = (x: Item): string => (x.local ? x.local.path : x.away.chatId);
const nameOf = (x: Item): string => (x.local ?? x.away).name;

/** All together, most recently used first; unknown goes last, in the order they came. */
function byLastUse(local: CentralIndexProject[], away: MeshOtherProject[]): Item[] {
  const all: Item[] = [...local.map((p) => ({ local: p })), ...away.map((p) => ({ away: p }))];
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

// Shared glyphs — see ./icons.tsx.
import { SearchIcon, PlusIcon, TrashIcon } from './icons';
import { Button, CloseButton, Pill, SectionLabel } from '../ui';
import { ScreenMark } from '../../shoot-mode';
import { prefersTouchInput } from '../../utils/touch-input';
import { Tooltip } from '../ui';

export function ProjectSwitcher({
  projects,
  activeId,
  onSelect,
  onClose,
  onAddProject,
  onDeleteProject,
  syncStatus,
  away,
  onOpenAway,
}: ProjectSwitcherProps) {
  useCopyVersion(); // a copy's ring moves in its row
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
            const rowClass = `relative flex items-center rounded-md transition-colors border ${isHighlighted ? 'border-accent bg-inset' : 'border-transparent'}`;
            const rest = {
              onMouseEnter: () => { setHighlightIndex(i); setMoved(true); },
              onMouseMove: () => { if (!isHighlighted || !moved) { setHighlightIndex(i); setMoved(true); } },
            };
            if (item.away) {
              const a = item.away;
              const copy = getCopy(a.chatId);
              const coming = copy && copy.phase !== 'failed' && copy.phase !== 'stopped' && copy.phase !== 'done' ? copy : null;
              const offline = !a.available ? 'Offline' : null;
              const line = coming ? awayWait(coming) : offline;
              return (
                <div key={a.chatId} className={rowClass} {...rest}>
                  <button
                    type="button"
                    aria-label={[a.name, `Only on ${awayDevices(a)}`, offline].filter(Boolean).join(', ')}
                    data-project-row=""
                    className="flex-1 min-w-0 flex items-center gap-2.5 px-2 py-2 text-left"
                    onClick={() => onOpenAway?.(a)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-fg truncate">{a.name}</span>
                      {line && <span className="block text-2xs text-fg-muted truncate">{line}</span>}
                    </span>
                    <span className="min-w-0 max-w-[60%] flex justify-end gap-2">
                      {copy?.phase === 'failed' && <Pill tone="danger" dot>Sync problem</Pill>}
                      <Pill tone="neutral" dot>Only on {awayDevices(a)}</Pill>
                    </span>
                  </button>
                  {coming && <span className="shrink-0 flex pr-2"><BigEnd file={awayFile(coming)} onStop={() => stopAway(coming)} /></span>}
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
            const sync = p.missing ? null : syncPillFor(p.path, syncStatus ?? null);
            const files = p.fileCount ?? p.stats.artifactCount;
            const filesLabel = p.fileCountTruncated ? `${files.toLocaleString()}+` : files.toLocaleString();
            const chats = p.conversationCount;
            return (
              // The highlight outline sits on the wrapper so the bin is inside the row's box.
              // No CSS :hover look: a second source would light two rows after arrow keys.
              <div key={p.id} className={rowClass} {...rest}>
                <button
                  type="button"
                  aria-current={isActive ? 'true' : undefined}
                  // Short name for screen readers and saved click paths.
                  aria-label={[shown, p.missing ? 'Folder missing' : sync?.short].filter(Boolean).join(', ')}
                  data-project-row=""
                  className="flex-1 min-w-0 flex items-center gap-2.5 px-2 py-2 text-left"
                  onClick={() => onSelect(p)}
                >
                  {/* No letter tile: the name leads the row. */}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-medium text-fg truncate">{shown}</span>
                    </span>
                    {/* The counts share the folder's line; the folder gives way first. */}
                    <span className="flex items-baseline gap-1 min-w-0 text-2xs text-fg-muted">
                      {!p.missing && (
                        <>
                          <span data-counts="" className="shrink-0 whitespace-nowrap">
                            <b className="font-semibold text-fg-2">{filesLabel}</b> file{files === 1 ? '' : 's'}
                            {typeof chats === 'number' && (
                              <> · <b className="font-semibold text-fg-2">{chats}</b> chat{chats === 1 ? '' : 's'}</>
                            )}
                          </span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <Tooltip text={p.path}>
                        <span className="min-w-0 block font-mono truncate">{p.path}</span>
                      </Tooltip>
                    </span>
                    {/* Description line, only when there is one. */}
                    {desc && (
                      <Tooltip text={desc}>
                        <span className="block text-2xs italic text-fg-dim truncate">
                          “{desc}”
                        </span>
                      </Tooltip>
                    )}
                  </span>
                  {/* Chips at the right edge. */}
                  <span className="shrink-0 flex items-center gap-2" data-centres-agree="project-row-status">
                    {p.missing && (
                      <Tooltip text="This folder isn't where it was — it was moved or deleted outside YouCoded.">
                        <span className="shrink-0 flex">
                          <Pill tone="warning" dot>Folder missing</Pill>
                        </span>
                      </Tooltip>
                    )}
                    {/* Sync status pill. */}
                    {sync && (
                      <Tooltip text={sync.detail}>
                        <span className="shrink-0 flex">
                          <Pill tone={sync.tone} dot>{sync.short}</Pill>
                        </span>
                      </Tooltip>
                    )}

                  </span>
                </button>
                {onDeleteProject && (
                  // display:none until the highlight is moved here, so the pills sit flush; always
                  // shown on touch.
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${shown} from your projects`}
                    title="Remove from your projects"
                    className={`shrink-0 mr-1 hover:text-destructive-fg pointer-coarse:inline-flex ${isHighlighted && moved ? 'inline-flex' : 'hidden'}`}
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
