// Choosing files on a paired screen: a small "This device / Your computer" menu, then a window over the computer's own
// folders. Choosing a folder opens the window straight away. Asked for through state/host-file-picker.ts.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button, CARD_LEVEL_1, Dialog, EmptyState, ErrorState, LoadingState, MenuItem, SearchFilterPill, SectionLabel } from './ui';
import { FileKindIcon, FolderIcon, ImageIcon } from './project-view/icons';
import { ScreenMark, useScreenOpen } from '../shoot-mode';
import { useEscClose } from '../hooks/use-esc-close';
import { useChunkedReveal } from '../hooks/use-chunked-reveal';
import { hostPick, requestHostPick, type HostPick } from '../state/host-file-picker';
import { formatRelativeTime } from '../utils/format-time';
import { announceFailed } from '../utils/announce';
import { formatBytes } from '../../shared/format-bytes';
import { fileKind } from '../../shared/artifacts/categorization';
import type { ComputerFile, ComputerFilesAnswer, ComputerFilesError, ComputerPlaces } from '../../shared/computer-files';

const YOUR_COMPUTER = 'Your computer';
const MENU_WIDTH = 224;

const WHY: Record<ComputerFilesError, string> = {
  'bad-request': 'This folder couldn’t be opened.',
  'not-found': 'This folder isn’t there any more.',
  'not-a-folder': 'This isn’t a folder.',
  'permission-denied': 'Your computer doesn’t let YouCoded open this folder.',
  'kept-on-computer': 'This folder is kept on the computer and isn’t available over remote access.',
  unavailable: 'Your computer couldn’t open this folder.',
};

export default function HostFilePicker() {
  const asked = useSyncExternalStore(hostPick.subscribe, hostPick.get);
  const [browsing, setBrowsing] = useState(false);
  const startBrowsing = useRef(false); // screenshots only: skip the menu
  useEffect(() => { setBrowsing(startBrowsing.current); startBrowsing.current = false; }, [asked]);
  useScreenOpen('files/host-picker', (sub) => {
    startBrowsing.current = sub === 'browse';
    void requestHostPick({ kind: sub === 'folder' ? 'folder' : 'files', anchor: document.querySelector('form'), fromDevice: async () => [] });
  }, ['browse', 'folder']);
  if (!asked) return null;
  if (browsing || asked.kind === 'folder') return <PickerWindow kind={asked.kind} onDone={asked.answer} />;
  return (
    <WhereMenu
      key={asked.id}
      anchor={asked.anchor ?? null}
      onClose={() => asked.answer([])}
      onComputer={() => setBrowsing(true)}
      onDevice={() => {
        // Called here, inside the press: a browser opens its file picker only then.
        const picking = asked.fromDevice?.() ?? Promise.resolve([]);
        picking.then(asked.answer, (e) => { announceFailed('attach the file', e); asked.answer([]); });
      }}
    />
  );
}

function WhereMenu({ anchor, onClose, onDevice, onComputer }: {
  anchor: HostPick['anchor']; onClose: () => void; onDevice: () => void; onComputer: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [gone, setGone] = useState(false);
  const [at] = useState<React.CSSProperties>(() => {
    const r = anchor?.getBoundingClientRect();
    if (!r) return { left: 12, bottom: 12 };
    const left = Math.max(8, Math.min(r.left, window.innerWidth - MENU_WIDTH - 8));
    // Whichever side has room: up from the message box, down from a toolbar.
    return r.top > window.innerHeight / 2 ? { left, bottom: window.innerHeight - r.top + 6 } : { left, top: r.bottom + 6 };
  });
  useEscClose(!gone, onClose);
  useLayoutEffect(() => { ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, []);
  useEffect(() => {
    if (gone) return;
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [gone, onClose]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    items[(items.indexOf(document.activeElement as HTMLElement) + 1) % items.length]?.focus();
  };
  // The phone's own picker is up: the menu is finished, but the request is still waiting for its files.
  if (gone) return null;
  return createPortal(
    <div ref={ref} role="menu" aria-label="Attach from" onKeyDown={onKeyDown}
      className="layer-surface fixed rounded-md p-1.5 text-sm" style={{ zIndex: 62, width: MENU_WIDTH, ...at }}>
      <ScreenMark name="files/host-picker" />
      <MenuItem onSelect={() => { setGone(true); onDevice(); }}><span className="flex items-center gap-2 min-h-8"><ImageIcon size={16} />This device</span></MenuItem>
      <MenuItem onSelect={onComputer}><span className="flex items-center gap-2 min-h-8"><FolderIcon size={16} />{YOUR_COMPUTER}</span></MenuItem>
    </div>,
    document.body,
  );
}

type Loaded<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'failed'; why: string };

/** Runs `ask` whenever `key` changes; a late answer to an older question is dropped. Null = nothing to ask. */
function useAsk<T>(key: string | null, ask: () => Promise<T | { failed: string }>): [Loaded<T>, () => void] {
  const [got, setGot] = useState<{ key: string | null; out: Loaded<T> }>({ key: null, out: { state: 'loading' } });
  const [again, setAgain] = useState(0);
  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => {
    if (key === null) return;
    let live = true;
    setGot({ key, out: { state: 'loading' } });
    askRef.current().then(
      (v) => { if (live) setGot({ key, out: v && typeof v === 'object' && 'failed' in v ? { state: 'failed', why: v.failed } : { state: 'ready', value: v as T } }); },
      () => { if (live) setGot({ key, out: { state: 'failed', why: 'Your computer didn’t answer.' } }); },
    );
    return () => { live = false; };
  }, [key, again]);
  return [got.key === key ? got.out : { state: 'loading' }, useCallback(() => setAgain((n) => n + 1), [])];
}

type Folder = Extract<ComputerFilesAnswer, { ok: true }>;
const orWhy = (a: ComputerFilesAnswer): Folder | { failed: string } => (a.ok ? a : { failed: WHY[a.error] ?? WHY.unavailable });

function PickerWindow({ kind, onDone }: { kind: HostPick['kind']; onDone: (paths: string[]) => void }) {
  const foldersOnly = kind === 'folder';
  // Where we have been; the last one is on screen. Empty = the start page.
  const [trail, setTrail] = useState<ComputerFile[]>([]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  const [asking, setAsking] = useState('');
  const here = trail.at(-1) ?? null;
  const typed = query.trim();
  useEffect(() => {
    const t = setTimeout(() => setAsking(typed), typed ? 300 : 0);
    return () => clearTimeout(t);
  }, [typed]);

  const [start, retryStart] = useAsk<ComputerPlaces>('start', () => window.claude.fs.places(foldersOnly));
  const [folder, retryFolder] = useAsk<Folder>(here?.path ?? null, async () => orWhy(await window.claude.fs.list(here!.path, foldersOnly)));
  const [found, retryFound] = useAsk<Folder>(typed && asking === typed ? `${here?.path ?? ''}\0${typed}` : null,
    async () => orWhy(await window.claude.fs.search(typed, here?.path, foldersOnly)));

  const press = useCallback((f: ComputerFile) => {
    if (f.isFolder) { setTrail((t) => [...t, f]); setQuery(''); return; }
    setPicked((was) => { const next = new Set(was); if (!next.delete(f.path)) next.add(f.path); return next; });
  }, []);

  const name = here ? (folder.state === 'ready' ? folder.value.name : here.name) : YOUR_COMPUTER;
  const where = here && folder.state === 'ready' ? folder.value.trail : undefined;
  const footer = (
    <div className="flex max-sm:flex-col-reverse sm:justify-end gap-2">
      <Button variant="secondary" className="max-sm:w-full" onClick={() => onDone([])}>Cancel</Button>
      {foldersOnly
        ? <Button className="max-sm:w-full" disabled={folder.state !== 'ready' || !here} onClick={() => { if (folder.state === 'ready') onDone([folder.value.path]); }}>{here ? `Use “${name}”` : 'Use folder'}</Button>
        : <Button className="max-sm:w-full" disabled={picked.size === 0} onClick={() => onDone([...picked])}>{picked.size === 0 ? 'Attach' : `Attach ${picked.size} file${picked.size === 1 ? '' : 's'}`}</Button>}
    </div>
  );
  return (
    <Dialog open onClose={() => onDone([])} onBack={here ? () => { setTrail((t) => t.slice(0, -1)); setQuery(''); } : undefined}
      title={foldersOnly ? 'Choose a folder' : name}
      subtitle={foldersOnly ? (where ? `${YOUR_COMPUTER}: ${where}` : YOUR_COMPUTER) : where}
      size="document" fill screen={foldersOnly ? 'files/host-picker/folder' : 'files/host-picker/browse'} footer={footer}>
      <SearchFilterPill value={query} onChange={setQuery} placeholder={`Search ${here ? name : 'your computer'}`} inputAriaLabel={`Search ${here ? name : 'your computer'}`} />
      {typed ? (
        <Answer got={found} what="files" verb="Searching" onRetry={retryFound} empty={`Nothing here is called “${typed}”.`}
          more="There may be more. Type more of the name, or open a folder and search there." resetKey={`${here?.path}\0${typed}`} picked={picked} onPress={press} />
      ) : here ? (
        <Answer got={folder} what="folder" onRetry={retryFolder} empty={foldersOnly ? 'No folders inside this one.' : 'This folder is empty.'}
          more="This folder has more than can be shown. Search to find the rest." resetKey={here.path} picked={picked} onPress={press} />
      ) : start.state === 'loading' ? <LoadingState what="your computer’s folders" />
        : start.state === 'failed' ? <ErrorState mode="recoverable" message={start.why} onRetry={retryStart} />
          : (
            <>
              {start.value.recent.length > 0 && <section className="space-y-2"><SectionLabel>Recent</SectionLabel><Rows rows={start.value.recent} resetKey="recent" picked={picked} onPress={press} /></section>}
              <section className="space-y-2"><SectionLabel>Places</SectionLabel><Rows rows={start.value.places} resetKey="places" picked={picked} onPress={press} /></section>
            </>
          )}
    </Dialog>
  );
}

interface RowsProps { resetKey: string; picked: ReadonlySet<string>; onPress: (f: ComputerFile) => void }

function Answer({ got, what, verb, onRetry, empty, more, ...rows }: RowsProps & {
  got: Loaded<Folder>; what: string; verb?: string; onRetry: () => void; empty: string; more: string;
}) {
  if (got.state === 'loading') return <LoadingState what={what} verb={verb} />;
  if (got.state === 'failed') return <ErrorState mode="recoverable" message={got.why} onRetry={onRetry} />;
  return (
    <>
      {got.value.entries.length === 0 ? <EmptyState message={empty} /> : <Rows rows={got.value.entries} {...rows} />}
      {got.value.truncated && <p className="px-1 text-2xs text-fg-muted">{more}</p>}
    </>
  );
}

function Rows({ rows, resetKey, picked, onPress }: RowsProps & { rows: readonly ComputerFile[] }) {
  const scroller = useRef<HTMLElement | null>(null);
  const setCard = useCallback((el: HTMLDivElement | null) => { scroller.current = el?.closest<HTMLElement>('.dialog-scroll') ?? null; }, []);
  const { visible, hasMore, sentinelRef } = useChunkedReveal(rows, { resetKey, rootRef: scroller });
  return (
    <div ref={setCard} className={`${CARD_LEVEL_1} p-1.5 flex flex-col gap-0.5`}>
      {visible.map((f) => <Row key={f.path} file={f} picked={picked.has(f.path)} onPress={onPress} />)}
      {hasMore && <div ref={sentinelRef} aria-hidden className="h-px" />}
    </div>
  );
}

// text-fg on the row: a bare <button> draws black text, unreadable in dark themes.
const Row = memo(function Row({ file, picked, onPress }: { file: ComputerFile; picked: boolean; onPress: (f: ComputerFile) => void }) {
  const about = useMemo(() => [
    file.folder,
    file.itemCount !== undefined ? `${file.itemCount} item${file.itemCount === 1 ? '' : 's'}` : null,
    file.sizeBytes !== undefined && file.folder === undefined ? formatBytes(file.sizeBytes) : null,
    file.mtimeMs !== undefined ? formatRelativeTime(file.mtimeMs) : null,
  ].filter(Boolean).join(' · '), [file]);
  return (
    <button type="button" aria-pressed={file.isFolder ? undefined : picked} onClick={() => onPress(file)} data-testid="host-file-row"
      className={`w-full min-h-11 px-2 py-1.5 rounded-md flex items-center gap-3 text-left transition-colors ${picked ? 'bg-accent text-on-accent' : 'text-fg hover:bg-inset'}`}>
      <span className={`shrink-0 ${picked ? '' : 'text-fg-muted'}`}>{file.isFolder ? <FolderIcon size={18} /> : <FileKindIcon kind={fileKind(file.path)} size={18} />}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm truncate">{file.name}</span>
        {about && <span className={`block text-2xs truncate ${picked ? 'opacity-80' : 'text-fg-muted'}`}>{about}</span>}
      </span>
    </button>
  );
});
