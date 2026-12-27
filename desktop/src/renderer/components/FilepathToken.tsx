import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { BigChipEnd } from './mesh/BigFile';
import { useProjectFile } from './mesh/project-files';
import { originalFileName } from '../../shared/upload-name';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { Tooltip } from './ui';
import { isPastedTextPath, PASTED_TEXT_LABEL } from '../../shared/pasted-text';

interface Props {
  path: string;
  sessionId: string;
  /** 'pill' (default) is the file chip in prose; 'inline' is dotted-underlined
   *  `label` text where a chip would repeat the name. Same behaviour. */
  variant?: 'pill' | 'inline';
  /** Text for the 'inline' variant. Defaults to the basename. */
  label?: string;
  /** Open a PDF at this page (a citation's `#page=N`). */
  page?: number;
  /** A message's own attachment chip: the message's time, so the version attached then opens. */
  attachedAt?: number;
}

// Inline SVG so the icon inherits currentColor.
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);

function FileGlyph({ ext }: { ext: string }) {
  const common = {
    width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const, className: 'text-fg-dim shrink-0',
  };
  if (IMAGE_EXTS.has(ext)) {
    return (
      <svg {...common}>
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <circle cx="9" cy="9" r="2" />
        <path d="m21 15-3.5-3.5L11 18" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

// Absolute path for the right-click menu: join project-relative paths to the cwd.
function resolveForMenu(p: string, cwd?: string): string {
  const norm = p.replace(/\\/g, '/');
  if (/^([a-zA-Z]:\/|\/|~)/.test(norm)) return p;
  if (cwd) return cwd.replace(/[\\/]+$/, '') + '/' + norm.replace(/^\.\//, '');
  return p;
}

export function FilepathToken({ path, sessionId, variant = 'pill', label, page, attachedAt }: Props) {
  // Optional: rendered without ArtifactProvider too, where a click is a no-op.
  // Narrow selector: only this session's cwd.
  const sessionCwd = useArtifactSelectorOptional((s) => s.sessionCwd?.[sessionId]);
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  // Basename inline; the full path is in the tooltip.
  const name = isPastedTextPath(path) ? PASTED_TEXT_LABEL : originalFileName(path.replace(/[\\/]+$/, '')) || path;
  const menuPath = resolveForMenu(path, sessionCwd);
  const cwd = sessionCwd;
  const meshFile = useProjectFile(cwd, path);

  // Shared with DeliverablesCard.
  const openFile = useOpenFilepath(sessionId);
  const onClick = () => { void openFile(path, page || attachedAt !== undefined ? { page, at: attachedAt } : undefined); };

  if (variant === 'inline') {
    return (
      <Tooltip text={path}>
      <button
        type="button"
        // select-text: <button>s are unselectable, and a copied sentence would
        // lose the file name.
        className="text-left underline decoration-dotted underline-offset-2 decoration-fg-muted hover:decoration-fg transition-colors select-text"
        onClick={onClick}
        data-file-path={menuPath || undefined}
        data-prose-file
      >
        {label ?? name}
      </button>
      </Tooltip>
    );
  }

  return (
    <Tooltip text={path}>
    <button
      type="button"
      // Recessed on --well so it differs from the bubble. select-text as above.
      className="group inline-flex items-center gap-1.5 align-middle px-2 py-0.5 rounded-md bg-well border border-edge hover:border-fg-muted transition-colors select-text"
      onClick={onClick}
      // For the right-click menu.
      data-file-path={menuPath || undefined}
      // Read aloud says its name (speakable.ts).
      data-prose-file
      // Copying over this chip gives the full path (chip-copy.ts).
      data-copy-path={menuPath || undefined}
    >
      <FileGlyph ext={ext} />
      <span className={`${meshFile ? 'whitespace-nowrap ' : ''}font-mono text-[0.85em] text-fg group-hover:underline underline-offset-2 decoration-fg-muted`}>
        {name}
      </span>
      {meshFile && <BigChipEnd file={meshFile} />}
    </button>
    </Tooltip>
  );
}
