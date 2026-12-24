// The "@" file list: sits above the message box, in the same place and surface as the quick-chip question.
import { useEffect, useRef } from 'react';
import { FileKindIcon } from '../project-view/icons';
import { fileKind } from '../../../shared/artifacts/categorization';
import { ScreenMark } from '../../shoot-mode';
import { ErrorState } from '../ui/states';
import { useScrollFade } from '../../hooks/useScrollFade';

interface Props {
  files: string[];
  selected: number;
  status: 'ok' | 'searching' | 'none' | 'failed' | 'no-folder';
  query: string;
  truncated: boolean;
  onPick: (rel: string) => void;
  onRetry: () => void;
}

export function FileMentionList({ files, selected, status, query, truncated, onPick, onRetry }: Props) {
  const current = useRef<HTMLButtonElement>(null);
  const listRef = useScrollFade<HTMLDivElement>();
  useEffect(() => { current.current?.scrollIntoView?.({ block: 'nearest' }); }, [selected, files[selected]]); // eslint-disable-line react-hooks/exhaustive-deps

  const note = status === 'searching' ? 'Searching…'
    : status === 'none' ? (query ? 'No files match.' : 'No files here.')
    : status === 'no-folder' ? 'This chat has no folder. Use the paperclip to attach a file.'
    : null;

  return (
    // preventDefault: a tap or click here must not take the focus (and a phone's keyboard) from the box.
    <div className="px-2 sm:px-3 pb-1.5" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}>
      <div className="layer-surface rounded-xl p-1 shadow-lg">
        <ScreenMark name="chat/at-files" />
        {status === 'failed' ? (
          <ErrorState message="Couldn’t list the files in this folder." onRetry={onRetry} />
        ) : note ? (
          <p className="px-2 py-1.5 text-xs text-fg-muted">{note}</p>
        ) : (
          <div ref={listRef} role="listbox" aria-label="Files in this chat's folder" className="scroll-mask relative max-h-56 overflow-y-auto">
            {files.map((rel, i) => {
              const cut = rel.lastIndexOf('/');
              const name = rel.slice(cut + 1);
              return (
                <button
                  key={rel}
                  ref={i === selected ? current : undefined}
                  type="button"
                  role="option"
                  aria-selected={i === selected}
                  tabIndex={-1}
                  onClick={() => onPick(rel)}
                  className={`w-full flex items-center gap-2 rounded-md px-2 py-1.5 pointer-coarse:py-2.5 text-left text-sm ${i === selected ? 'bg-accent/10 text-fg' : 'text-fg-2 hover:bg-inset hover:text-fg'}`}
                >
                  <span className="shrink-0 text-fg-dim"><FileKindIcon kind={fileKind(rel)} size={14} /></span>
                  <span className="truncate max-w-3/4">{name}</span>
                  {cut > 0 && <span className="truncate min-w-0 text-xs text-fg-muted">{rel.slice(0, cut)}</span>}
                </button>
              );
            })}
          </div>
        )}
        {truncated && status === 'ok' && <p className="px-2 pt-1 text-2xs text-fg-muted">Keep typing to find more.</p>}
      </div>
    </div>
  );
}
