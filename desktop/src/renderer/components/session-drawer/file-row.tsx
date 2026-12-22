// One row of the drawer's file list, and how a file's name, size and history read.
import React from 'react';
import type { ArtifactRecord, VersionEvent } from '../../../shared/artifacts/types';
import { formatRelativeTime } from '../../utils/format-time';
import { CloseButton, Tooltip } from '../ui';
import { ArtifactThumbnail } from '../ArtifactThumbnail';
import { formatBytes } from '../../../shared/format-bytes';

// ─── ArtifactListItem ────────────────────────────────────────────────────────

interface ListItemProps {
  artifact: ArtifactRecord;
  projectRoot: string;
  isActive: boolean;
  isDeleted: boolean;
  // WHY: the row's word/timestamp describe what THIS session did to the file,
  // not the record's whole history — see statusInfo/lastModifiedInSession.
  sessionId: string;
  // Task 12: id-taking instead of a bound closure — the SAME function on
  // every row (see `rowActions`/onSelectId/onRemoveId in SessionDrawer above)
  // so this component's React.memo wrapper can bail out on unaffected rows.
  // A skipped render still calls the CURRENT behaviour: the handler reads it
  // through a ref, not through this prop's closure.
  onSelectId: (id: string) => void;
  onRemoveId: (id: string) => void;
}

function ArtifactListItemImpl({ artifact, projectRoot, isActive, isDeleted, sessionId, onSelectId, onRemoveId }: ListItemProps) {
  const statusWord = statusInfo(artifact, isDeleted, sessionId);
  const relTime = formatRelativeTime(lastModifiedInSession(artifact, sessionId));
  const fileName = artifact.path.split('/').pop() ?? artifact.path;
  // Discovered (on-disk-only) records have no sidecar entry to remove — read
  // off the artifact DATA itself (same check the old per-row
  // `onRemove={discovered ? undefined : …}` made) rather than as a separate
  // prop, so every prop this component takes stays either data or the one
  // shared stable handler — exactly what the memo below needs.
  const canRemove = !(artifact as any).discovered;

  return (
    // group/relative wrapper hosts the hover-revealed remove × (a button can't
    // nest inside the select button) — same pattern as ProjectSwitcher rows.
    // WHY: keep the card unclipped so the remove button's 44px coarse-hit
    // pseudo-element can extend into the row gutter on touch screens.
    <div className="group relative mx-2 my-1.5 rounded-lg border border-edge-dim bg-inset">
      <Tooltip text={isDeleted ? 'Deleted (file is no longer on disk)' : ''}>
      <button
        // WHY bg-accent/10, not bg-inset, when selected (fix batch 1,
        // 2026-09-24): both this and the hover state used the SAME token, so
        // a hovered-but-not-selected row looked identical to the actually
        // selected one (inventory/cards-rows-spacing.md's hover/selected
        // collision finding). Selected gets an accent tint, matching
        // ModelPicker/FolderSwitcher; hover only applies when NOT selected.
        className={`w-full text-left rounded-lg px-2 py-2.5 ${canRemove ? 'pr-8' : ''} transition-colors ${
          isActive ? 'bg-accent/10' : 'hover:bg-inset'
        } ${isDeleted ? 'opacity-50' : ''}`}
        onClick={() => onSelectId(artifact.id)}
      >
        {/* WHY: the real file preview identifies a row faster than another file-type word;
            text centers against its 48px height; status remains a word, not a glyph. */}
        <div className="flex items-center gap-2 min-w-0">
          <ArtifactThumbnail artifact={artifact} projectPath={projectRoot} className="shrink-0 rounded border border-edge-dim w-21 h-12" bgClass="bg-canvas" />
          <div className="min-w-0 flex-1 flex flex-col justify-center gap-1">
            <span className={`font-medium text-xs truncate ${isDeleted ? 'line-through' : ''}`}>{fileName}</span>
            <div className="text-3xs text-fg-muted">{statusWord} · {relTime}</div>
          </div>
        </div>
      </button>
      </Tooltip>
      {canRemove && (
        <Tooltip text={`Remove ${fileName} from this list (the file itself is not deleted)`}>
          <CloseButton
            // w-6 h-6 survives as a className override: hover-revealed row affordance,
            // sized to the row rather than the standard 28px panel-header closer.
            className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity w-6 h-6 rounded-md"
            label={`Remove ${fileName} from this list`}
            onClick={(e) => { e.stopPropagation(); onRemoveId(artifact.id); }}
          />
        </Tooltip>
      )}
    </div>
  );
}

// Task 12 ("Side drawer rows memoised"): default shallow compare is safe
// because every prop is DATA — projectRoot (stable), artifact (same object
// across a `listedArtifacts` recompute: filter/slice/sort never clone
// elements — see the useMemo above), isActive/isDeleted (primitives,
// `===` per row), sessionId (this drawer's own session, constant while it
// draws one session's list) — or the ONE stable onSelectId/onRemoveId pair
// every row shares. Before this, `onSelect`/`onRemove` were fresh closures
// built inside the `.map()` on every SessionDrawer render (a keystroke in
// the search box included), so every row redrew regardless of whether ITS
// data had changed.
export const ArtifactListItem = React.memo(ArtifactListItemImpl);

// ─── Helpers ─────────────────────────────────────────────────────────────────

// WHY: the drawer is a per-session activity log, but every row/footer label
// used RECORD-GLOBAL data (all versions across every session that ever
// touched the file). A file edited weeks ago in another session and merely
// read in THIS session showed "edited · <that other session's old date>" —
// neither the word nor the date described what this session actually did.
// This helper scopes version lookups to `sessionId` so callers can compute
// both the status word and the timestamp from only this session's events.
function versionsInSession(artifact: ArtifactRecord, sessionId: string): VersionEvent[] {
  return artifact.versions.filter((v) => v.sessionId === sessionId);
}

// Session-scoped status word: deleted (unchanged short-circuit), viewed (this
// session's versions are all 'read'), delivered (this session's versions are
// all 'read'/'delivered' with at least one 'delivered'), edited (>1 modifying
// version THIS session), created (exactly one). Falls back to the
// record-global count only if this session somehow has zero version events
// for the artifact — that shouldn't happen (the artifact wouldn't be in this
// session's list at all), but an empty label would be worse than the old
// (still-wrong) global word.
export function statusInfo(artifact: ArtifactRecord, isDeleted: boolean, sessionId: string): string {
  if (isDeleted) return 'deleted';
  const sessionVersions = versionsInSession(artifact, sessionId);
  const versions = sessionVersions.length > 0 ? sessionVersions : artifact.versions;
  // 'read' and 'delivered' are not modifications. A delivered-only file says
  // "delivered" (more than a view, less than an edit) — spec 2026-08-25 §4.2.
  const modifying = versions.filter((v) => v.type !== 'read' && v.type !== 'delivered').length;
  if (modifying === 0) return versions.some((v) => v.type === 'delivered') ? 'delivered' : 'viewed';
  if (modifying > 1) return 'edited';
  return 'created';
}

// Session-scoped row timestamp: the latest version THIS session logged for
// the artifact, not the record's global lastModified cache (which can be
// weeks stale relative to what this session did). Falls back to the global
// cache for the same no-events-this-session edge case as statusInfo above.
export function lastModifiedInSession(artifact: ArtifactRecord, sessionId: string): string {
  const sessionVersions = versionsInSession(artifact, sessionId);
  if (sessionVersions.length === 0) return artifact.lastModified;
  return sessionVersions.reduce((latest, v) => (v.ts > latest ? v.ts : latest), sessionVersions[0].ts);
}

export function fileNameOf(a: ArtifactRecord): string {
  return a.path.split('/').pop() ?? a.path;
}

export function baseName(p: string): string {
  const fn = p.split('/').pop() ?? p;
  const dot = fn.lastIndexOf('.');
  return dot > 0 ? fn.slice(0, dot) : fn;
}

export function extOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot) : '';
}

// sizeBytes (from artifacts:get) wins over measuring the string: once a big
// file is served as a PREFIX, the string in memory is 400 bytes and the file is
// 8.4 MB. Measuring the string would state the wrong size with total confidence.
export function formatSize(content: string, sizeBytes?: number): string {
  const bytes = sizeBytes ?? new Blob([content]).size;
  return formatBytes(bytes); // 1000-based (card #143, Destin 2026-11-12)
}
