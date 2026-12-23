// ContextTab — one project's agent-context files (CLAUDE.md/AGENTS.md, rules, memory) in three
// groups, each explained with an (i) button. Load timing is spelled out in words. Data comes from
// ProjectView as `groups`. Rows use bg-panel, not .layer-surface, whose overflow:hidden clips text.
import React from 'react';
import type {
  ContextGroup,
  ContextFile,
  ContextScope,
} from '../../../../shared/project-context-types';
import { ContextIntroBanner } from '../ContextIntroBanner';
// Shared with ContextEditorOverlay.
import { timingLabel } from '../context-labels';
import { Button, CARD_LEVEL_1, ErrorState } from '../../ui';
import { TabHeading } from '../TabHeading';
import { useScrollFade } from '../../../hooks/useScrollFade';
import { useAgySetUp } from '../../../hooks/useAgySetUp';

interface ContextTabProps {
  // Cached by ProjectView. null = still loading.
  groups: ContextGroup[] | null;
  onEditFile: (file: ContextFile) => void;
  onOpenInfo: (scope: ContextScope) => void;
  /** Why the list could not be read, or null. An empty list with this set is NOT "no context files". */
  loadError?: string | null;
  onRetry?: () => void;
  /** Writes the project's first instructions file. Absent where files cannot be saved (a paired browser). */
  onAddInstructions?: () => void;
  /** The same for the every-project file, at the path the computer named. */
  onAddGlobalInstructions?: (path: string) => void;
}

// Descriptions are exact wording with NO trailing periods. Labels name "instructions", matching
// the tab's name.
// alone no longer said what the group contained.
const GROUP_META: Record<ContextScope, { label: string; desc: string }> = {
  project: { label: 'Project instructions', desc: 'May be loaded for conversations in this project' },
  global: { label: 'Global instructions', desc: 'Loaded before every conversation on this device' },
  memory: { label: 'Memory', desc: 'Recalled when relevant to a conversation' },
};

// Row icon by scope.
function FileGlyph({ scope, size = 17 }: { scope: ContextScope; size?: number }) {
  const common = {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const, 'aria-hidden': true,
  };
  if (scope === 'global') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="10" /><path d="M2 12h20" />
        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
    );
  }
  if (scope === 'memory') {
    return (
      <svg {...common}>
        <path d="M12 5a3 3 0 1 0-5.997.142 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
        <path d="M12 5a3 3 0 1 1 5.997.142 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" />
    </svg>
  );
}

// An "i", not a status glyph.
import { InfoIcon } from '../icons';
import { useScreenOpen } from '../../../shoot-mode';
import { Tooltip } from '../../ui';

// Outer clips, inner scrolls with FilesTab's `p-2 -m-2`, so all three tabs' scrollbars line up.
function ContextTabShell({ children }: { children: React.ReactNode }) {
  // Drives the .scroll-mask edge fade.
  const scrollRef = useScrollFade<HTMLDivElement>();
  return (
    <div className="flex flex-col h-full overflow-hidden px-2 sm:px-4 pt-4 pb-4 min-w-0 max-sm:h-auto max-sm:overflow-visible">
      <div ref={scrollRef} className="scroll-mask scroll-mask--wide flex-1 overflow-auto scrollbar-none max-sm:overflow-visible flex flex-col content-start p-2 -m-2">
        {children}
      </div>
    </div>
  );
}

export function ContextTab({ groups, onEditFile, onOpenInfo, loadError, onRetry, onAddInstructions, onAddGlobalInstructions }: ContextTabProps) {
  // Antigravity reads its own every-project file, so "every conversation" would not be true with it set up.
  const agy = useAgySetUp({ fresh: false });
  // Photo-only: `shoot` opens the first file's editor, or the explainer.
  useScreenOpen('projects/context/editor', () => { const f = groups?.flatMap((g) => g.files)[0]; if (f) onEditFile(f); });
  useScreenOpen('projects/context/how', () => onOpenInfo('project'));
  if (groups === null) {
    return (
      <ContextTabShell>
        <ContextIntroBanner />
        <p className="text-sm text-fg-muted">Loading…</p>
      </ContextTabShell>
    );
  }

  if (groups.length === 0 && loadError && onRetry) {
    // A failed read is not "no context files".
    return (
      <ContextTabShell>
        <ContextIntroBanner />
        <ErrorState variant="inline" message={`Couldn't load this project's instructions and memories: ${loadError}`} onRetry={onRetry} />
      </ContextTabShell>
    );
  }

  if (groups.length === 0) {
    return (
      <ContextTabShell>
        <ContextIntroBanner />
        <p className="text-sm text-fg-muted">No instructions or memories for this project yet.</p>
      </ContextTabShell>
    );
  }

  return (
    <ContextTabShell>
      <ContextIntroBanner />
      {groups.map((group) => {
        const meta = GROUP_META[group.scope];
        const desc = group.scope === 'global' && agy
          ? `${meta.desc}. Antigravity chats use their own file instead: ~/.gemini/GEMINI.md`
          : meta.desc;
        const createPath = group.createPath;
        const add = group.scope === 'project' ? onAddInstructions
          : createPath && onAddGlobalInstructions ? () => onAddGlobalInstructions(createPath) : undefined;
        return (
          <div key={group.scope} className="mb-5 shrink-0">
            {/* The shared heading row: description under the heading, (i) as its tool. */}
            <div className="mb-2">
            <TabHeading
              description={desc}
              action={(
                <Tooltip text="Learn how these work">
                  <button
                    type="button"
                    className="w-6 h-6 rounded-md inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-inset transition-colors"
                    aria-label={`How ${meta.label} context works`}
                    onClick={() => onOpenInfo(group.scope)}
                  >
                    <InfoIcon />
                  </button>
                </Tooltip>
              )}
            >
              {meta.label}
            </TabHeading>
            </div>

            {group.files.length === 0 ? (
              add ? (
                <div className="flex items-center justify-between gap-3 px-1 py-1">
                  <p className="text-xs text-fg-muted">None yet</p>
                  <Button variant="secondary" size="sm" className="shrink-0" onClick={add}>Add instructions</Button>
                </div>
              ) : <p className="text-xs text-fg-muted px-1 py-1">None found</p>
            ) : (
              <div className="flex flex-col gap-2">
                {group.files.map((f) => (
                  <Tooltip key={f.id} text={f.absolutePath}>
                    <button
                      type="button"
                      // The app's one first-level card.
                      className={`w-full text-left flex items-center gap-3 ${CARD_LEVEL_1} p-3 shrink-0 hover:bg-inset transition-colors`}
                      onClick={() => onEditFile(f)}
                    >
                      <span className="w-9 h-9 rounded-md shrink-0 inline-flex items-center justify-center bg-inset text-fg-dim">
                        <FileGlyph scope={group.scope} size={17} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="text-sm font-medium font-mono text-fg truncate">{f.label}</span>
                          {/* Plain-text load badge. */}
                          <span className="inline-flex items-center text-3xs text-fg-dim bg-well border border-edge-dim rounded-full px-2 py-0.5 shrink-0">
                            {timingLabel(f)}
                          </span>
                        </span>
                        {f.description ? (
                          <span className="block text-xs text-fg-2 truncate mt-0.5">{f.description}</span>
                        ) : null}
                      </span>
                      {f.size ? (
                        <span className="text-2xs text-fg-muted font-mono shrink-0">{f.size}</span>
                      ) : null}
                    </button>
                  </Tooltip>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </ContextTabShell>
  );
}
