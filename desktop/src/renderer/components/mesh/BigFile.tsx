// A large project file that is not on this device, wherever a file is shown: one round control that
// downloads it and stops it, or a few words when it cannot come yet.
import React from 'react';
import type { MeshProjectFile } from '../../../shared/mesh-devices-types';
import { formatFileSize } from '../../../shared/remote-file-limits';
import { Callout } from '../ui';
import { DownloadIcon } from '../project-view/detail-tool-icons';
import { getProjectFile, stopProjectFile, type AwayFile } from './project-files';
import { reachNow, useReach } from './reach';
import { watchWords } from './mesh-words';

const movable = (f: MeshProjectFile): boolean => f.state === 'not-here' || f.state === 'downloading';

/** The words under a name when the file cannot come yet; null while it can. */
export function bigLine(f: MeshProjectFile): string | null {
  if (f.state === 'cant-now') { const r = reachNow(); return r === 'starting' ? '' : f.from && r === 'known' ? `Waiting for ${f.from}` : 'Waiting'; }
  return f.state === 'no-room' ? 'Not enough room' : null;
}

const sentence = (f: MeshProjectFile): string => {
  if (f.state === 'cant-now') return reachNow() === 'offline' ? watchWords.offlineHere : f.from && reachNow() === 'known' ? `${f.from} is off. This carries on by itself when it is back on.` : '';
  return f.free === undefined ? 'Not enough room.' : `Not enough room. ${formatFileSize(f.free)} free on this device.`;
};

/** WHY a span, not a button: it sits inside rows and cards that are themselves buttons. */
function BigControl({ file, size, onStop }: { file: AwayFile; size: 'card' | 'row' | 'chip'; /** what Stop does when this is not a file */ onStop?: () => void }) {
  const box = size === 'card' ? 'w-11 h-11' : size === 'row' ? 'w-[22px] h-[22px]' : 'w-4 h-4';
  const glyph = size === 'card' ? 18 : size === 'row' ? 13 : 10;
  const stop = size === 'card' ? 16 : size === 'row' ? 9 : 7;
  const coming = file.state === 'downloading';
  const c = 2 * Math.PI * 21;
  const w = size === 'card' ? 4 : size === 'row' ? 4.5 : 5.5;
  const part = file.size ? Math.min(1, file.done / file.size) : 0;
  const press = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (coming && onStop) { onStop(); return; }
    void (coming ? stopProjectFile : getProjectFile)(file);
  };
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={coming ? 'Stop' : 'Download'}
      onClick={press}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') press(e); }}
      // The press area is larger than what is drawn.
      className={`${box} relative shrink-0 inline-flex items-center justify-center rounded-full text-fg-2 hover:text-fg before:absolute before:-inset-3 ${coming ? '' : 'border border-edge-dim'}`}
    >
      {coming ? (
        <>
          <svg viewBox="0 0 48 48" className="absolute inset-0 w-full h-full -rotate-90" fill="none" strokeWidth={w} strokeLinecap="round" aria-hidden="true">
            <circle cx="24" cy="24" r="21" stroke="currentColor" opacity={0.18} />
            <circle cx="24" cy="24" r="21" stroke="currentColor" strokeDasharray={c} strokeDashoffset={c * (1 - part)} />
          </svg>
          <svg width={stop} height={stop} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3" /></svg>
        </>
      ) : <DownloadIcon size={glyph} />}
    </span>
  );
}

/** A card's picture area. */
export function BigThumb({ file, small }: { file: AwayFile; small?: boolean }) {
  return (
    <div className={`flex-1 min-h-0 w-full border-b border-edge-dim bg-inset flex flex-col items-center justify-center ${small ? 'gap-0.5' : 'gap-2'}`}>
      {movable(file)
        ? <><BigControl file={file} size={small ? 'row' : 'card'} /><span className="text-2xs text-fg-muted tabular-nums">{formatFileSize(file.size)}</span></>
        : <span className="text-2xl font-mono text-fg-muted uppercase">{file.path.split('.').pop()}</span>}
    </div>
  );
}

/** Over the old version's picture, while a newer one is not here: the row's size and control. */
export function BigCorner({ file }: { file: AwayFile }) {
  if (!movable(file)) return null;
  return <div className="absolute right-1.5 bottom-1.5 rounded-full border border-edge-dim bg-panel pl-2 pr-1.5 py-1 flex"><BigEnd file={file} /></div>;
}

/** A row's right end: size, then the control, last on the line. `line`: inside one line of small text, so the ring is no taller than it (its press area stays large). */
export function BigEnd({ file, onStop, line = false }: { file: AwayFile; onStop?: () => void; line?: boolean }) {
  if (!movable(file)) return null;
  return (
    <span className={`shrink-0 flex items-center gap-2 ${line ? '' : '-my-1'}`}>
      {file.size > 0 && <span className="text-2xs text-fg-muted tabular-nums">{formatFileSize(file.size)}</span>}
      <BigControl file={file} size={line ? 'chip' : 'row'} onStop={onStop} />
    </span>
  );
}

export function BigChipEnd({ file }: { file: AwayFile }) {
  if (!movable(file)) return <span className="whitespace-nowrap text-2xs text-fg-muted">{bigLine(file)}</span>;
  return <><span className="whitespace-nowrap text-2xs text-fg-muted tabular-nums">{formatFileSize(file.size)}</span><BigControl file={file} size="chip" /></>;
}

/** The file screen's body until the file is here. */
export function BigViewer({ file, onStop }: { file: AwayFile; onStop?: () => void }) {
  useReach(); // drawn again when the connection comes or goes
  return (
    <div className="h-full flex flex-col items-center justify-center gap-2 px-4">
      {movable(file)
        ? <><BigControl file={file} size="card" onStop={onStop} />{file.size > 0 && <span className="text-xs text-fg-muted tabular-nums">{formatFileSize(file.size)}</span>}</>
        : sentence(file)
          ? <Callout compact tone={file.state === 'cant-now' ? 'info' : 'warning'} className="w-full max-w-md">{sentence(file)}</Callout>
          : <span className="text-xs text-fg-muted tabular-nums">{formatFileSize(file.size)}</span>}
    </div>
  );
}
