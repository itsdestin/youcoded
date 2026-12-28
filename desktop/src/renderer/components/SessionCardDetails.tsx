// Parts of a past-conversation card (tags, details line, Complete button), shared by the Resume
// browser and Project View so the two cards can't drift.
import type { PastSession } from '../../shared/types';
import type { TagRecord } from '../../shared/tags';
import { TagChip, TagStack } from './tags/TagChip';
import { ModelIcon } from './model/ModelPicker';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';
import { Tooltip } from './ui';
import { formatBytes } from '../../shared/format-bytes';
import { ProjectName } from './ProjectName';
import { formatFullDateTime, formatRelativeTime } from '../utils/format-time';

// Shared raised-card surface. BASE is separate because the Resume card swaps its border colour.
export const SESSION_CARD_SURFACE_BASE = 'rounded-lg border bg-inset card-raised transition-colors';
export const SESSION_CARD_SURFACE = `${SESSION_CARD_SURFACE_BASE} border-edge-dim hover:border-edge`;

/** One-line title. */
export function SessionCardTitle({ title }: { title: string }) {
  return <span className="block py-1 text-sm-tight font-semibold text-fg truncate">{title}</span>;
}

function formatSize(bytes: number): string {
  return formatBytes(bytes, { kbDecimals: 0, compact: true }); // 1000-based
}

// Strip only a TRAILING 8-digit release date from Claude ids; other digits stay.
function formatModelId(id: string): string {
  return id.replace(/-\d{8}$/, '');
}

/** Tag chips. Pinned and Complete are icons on the Resume card, not chips. `tagsById` is passed
 *  in: useTagRegistry loads the registry, one load per card otherwise. */
export function SessionCardTags({ session: s, tagsById, className = '' }: {
  session: PastSession;
  tagsById: ReadonlyMap<string, TagRecord>;
  className?: string;
}) {
  if (!((s.tags && s.tags.length > 0) || s.note)) return null;
  const tags = (s.tags ?? []).map((id) => tagsById.get(id)).filter((t): t is TagRecord => !!t);
  return (
    <div className={`flex items-center gap-1 mt-0.5 flex-wrap ${className}`}>
      {/* Three or more: one stacked button that rolls out on hover. */}
      {tags.length >= 3 ? <TagStack tags={tags} /> : tags.map((t) => <TagChip key={t.id} tag={t} />)}
      {s.note && <Tooltip text={s.note}>
        <span className="text-4xs text-fg-muted">📝 note</span>
      </Tooltip>}
    </div>
  );
}

/**
 * Bottom line: project · model · size on the left, time on the right. Built as segments because
 * project and model are optional, so no stray dots.
 */
export function SessionCardMeta({ session: s, showProject, device }: { session: PastSession; showProject: boolean; /** Mesh only: the device chip. When given it takes the model's place on the row (owner deck chats C-1: the model shows only in the opened card). */ device?: React.ReactNode }) {
  const project = s.projectPath.replace(/\\/g, '/').split('/').pop() ?? '';
  // WHY: the Mesh's own shrink rules apply only where it adds something to the row (a device chip, or "(Not Available)"); otherwise names cut off as they do without the Mesh
  const kept = !!device || !!s.missingProject;
  // WHY (real iPhone): a folder marked "(Not Available)" fills a phone row, leaving the device no width, so there it takes its own line and the rest follows on the next
  const twoLines = showProject && !!device && !!s.missingProject;
  return (
    <div className="flex items-center gap-1.5 text-3xs text-fg-muted">
      {!s.open && (s.folderGone || s.notSyncedYet) ? (
        // Resume needs the transcript on this device. A project that is only not on this device keeps the row and
        // marks its name "(Not Available)".
        <span className="truncate flex-1 min-w-0">
          {s.notSyncedYet ? 'Not synced to this device yet' : 'Its folder is gone'}
        </span>
      ) : (
        <span className={`flex items-center gap-1.5 flex-1 min-w-0 overflow-hidden${twoLines ? ' max-sm:flex-wrap' : ''}`}>
          {[
            s.open ? <span key="open" className="shrink-0 text-fg-2">Already open</span> : null,
            // Same folder glyph as the project picker.
            // WHY min width on the project (U7): with a long name + "(Not Available)" + size + age the name shrank to nothing; it now keeps room for about 8 letters (8ch, so short names are not padded) and the size gives way first
            showProject ? (
              // WHY the project gives way first (flexShrink 100 against the device's 1: the long name shortens, never below its minimum, and only then the device label; size and age never shrink) — a plain equal shrink cut the device label while the name still had room to give
              // WHY a computed minimum instead of shrink-0 (R5a, live: "323KE" and "This computer · 2" clipped on WIDE rows): shrink-0 made the project block push the size and device out of the row; now it keeps room for up to 12 letters (plus the mark, plus the folder icon) and every other segment may give way
              <span key="project" className={`flex items-center gap-1${kept ? '' : ' min-w-0'}${twoLines ? ' max-sm:basis-full' : ''}`} data-meta-segment="project" style={kept ? { flexShrink: 100, minWidth: `${Math.min(project.length, 12) + (s.missingProject ? 16 : 0) + 2}ch` } : undefined}>
                <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                </svg>
                <ProjectName name={project} missing={s.missingProject} />
              </span>
            ) : null,
            // Last model this conversation actually RAN on. Rendered only when
            // the record has one — showing the app default here would be a
            // guess dressed as history (see PastSession.lastUsedModel).
            // WHY (Mesh, owner deck chats C-1, answered: "hide the model from the main row and instead show the device name next to a monitor icon styled kinda like the folder. model would just show in the expanded view"): with a device chip the model leaves the row; the chip pairs with the project chip.
            device ? <span key="device" data-meta-segment="device" style={{ flexShrink: 1 }} className="flex items-center min-w-0 max-w-3/5 overflow-hidden">{device}</span> : null,
            // Only the recorded model; the app default would be a guess.
            s.lastUsedModel && !device ? (
              <Tooltip key="model" text={`Last used ${s.lastUsedModel.modelId} (${s.lastUsedModel.providerLabel})`}>
                <span
                  // overflow-hidden (D2): when the project name keeps its room, the model gives way fully instead of its icon drawing over the project's mark
                  className={`flex items-center gap-1 min-w-0${kept ? ' overflow-hidden' : ''}`}
                >
                  {/* Company mark carries the colour; the name stays muted. */}
                  {(() => {
                    const b = resolveModelBrand(s.lastUsedModel.modelId, s.lastUsedModel.providerType);
                    return b?.icon
                      ? <span className="shrink-0 inline-flex" style={{ color: b.color }}><ProviderIcon icon={b.icon} size={12} /></span>
                      : <ModelIcon className="w-3 h-3 shrink-0" />;
                  })()}
                  <span className="truncate">{formatModelId(s.lastUsedModel.modelId)}</span>
                </span>
              </Tooltip>
            ) : null,
            // The side panel's search index records no size (0).
            s.size > 0 ? <span key="size" className="shrink-0">{formatSize(s.size)}</span> : null,
          ]
            .filter(Boolean)
            // No dangling dot.
            .flatMap((node, i) => (i === 0
              ? [node]
              : [<span key={`sep-${i}`} className={`shrink-0${twoLines && (i === 1 || (s.open && i === 2)) ? ' max-sm:hidden' : ''}`}>·</span>, node]))}
        </span>
      )}
      <CardTime when={s.lastModified} pad={kept} />
    </div>
  );
}

// Past a week the card shows a date alone, so two chats from one day look alike: hover gives the time.
function CardTime({ when, pad }: { when: number; pad?: boolean }) {
  const time = <span className={`shrink-0 ml-auto${pad ? ' pl-3' : ''}`}>{formatRelativeTime(when)}</span>;
  const full = Date.now() - when >= 7 * 86_400_000 ? formatFullDateTime(when) : '';
  return full ? <Tooltip text={full}>{time}</Tooltip> : time;
}

/** Mark complete or undo, on the Resume card and Projects preview. Hover copy is a question so it
 *  reads as an action. */
export function CompleteToggle({ done, name, onToggle, className = '', titles }: {
  done: boolean;
  name: string;
  onToggle: (next: boolean) => void;
  className?: string;
  /** Other hover copy (resolved doc comments reuse this). */
  titles?: { set: string; unset: string };
}) {
  return (
    <Tooltip text={titles
        ? (done ? titles.set : titles.unset)
        : (done ? 'Marked complete — hidden unless Show complete is on. Click to undo.' : 'Mark this session complete?')}>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onToggle(!done); }}
        aria-pressed={done}
        aria-label={done ? `Mark ${name} not complete` : `Mark ${name} complete`}
        // Explicit cursor-pointer: a bare button defaults to `cursor: default` and flickers beside
        // neighbours (see CommentActions.tsx).
        className={`rounded-sm cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          done ? 'text-accent' : 'text-fg-faint hover:text-fg-2'
        } ${className}`}
      >
        {/* Filled when set. */}
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="12" cy="12" r="9" fill={done ? 'currentColor' : 'none'} />
          {/* var(--canvas), not white, to survive dark themes. */}
          <path d="M8 12.5l2.5 2.5L16 9.5" stroke={done ? 'var(--canvas)' : 'currentColor'} />
        </svg>
      </button>
    </Tooltip>
  );
}
