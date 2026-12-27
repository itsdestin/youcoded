// The files of a synced project that are not (wholly) on this device, asked of the Mesh once per folder
// however many rows and chips show them. The Mesh sends nothing when a download moves, so this asks again.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { MeshBridge, MeshProjectFile } from '../../../shared/mesh-devices-types';
import { announce } from '../../utils/announce';

const bridge = (): MeshBridge | undefined => (window as any).claude?.mesh;

/** A row, with the synced project it belongs to: what `get` and `stop` are asked with. */
export type AwayFile = MeshProjectFile & { root: string };
/** Keyed by absolute path. */
type Files = ReadonlyMap<string, AwayFile>;
const NONE: Files = new Map();
interface Folder { files: Files; seen: string; listeners: Set<() => void>; timer: ReturnType<typeof setTimeout> | null; asking?: boolean; off?: () => void }
const folders = new Map<string, Folder>();

async function ask(folder: string): Promise<void> {
  const entry = folders.get(folder);
  if (!entry) return;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  entry.asking = true;
  const res = await bridge()?.projectFiles?.({ folder }).catch(() => null /* benign: asked again below; the last answer stays */);
  entry.asking = false;
  if (folders.get(folder) !== entry) return;
  if (res) {
    const root = res.ok ? res.root.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    const rows = res.ok ? res.files.map((f) => ({ ...f, root: res.root })) : [];
    const seen = JSON.stringify(rows);
    if (seen !== entry.seen) {
      entry.seen = seen;
      entry.files = rows.length ? new Map(rows.map((r) => [`${root}/${r.path}`, r])) : NONE;
      entry.listeners.forEach((l) => l());
    }
  }
  if (entry.timer) clearTimeout(entry.timer);
  // Asked again each second while a download moves, and slowly while one waits, so it comes alive by itself.
  const states = [...entry.files.values()].map((f) => f.state);
  const ms = states.includes('downloading') ? 1000 : states.some((x) => x === 'cant-now' || x === 'no-room') ? 5000 : null;
  entry.timer = ms ? setTimeout(() => void ask(folder), ms) : null;
}

function subscribe(folder: string, listener: () => void): () => void {
  let entry = folders.get(folder);
  if (!entry) {
    entry = { files: NONE, seen: '[]', listeners: new Set(), timer: null };
    folders.set(folder, entry);
    entry.off = bridge()?.onNoticesChanged?.(() => void ask(folder));
  }
  if (!entry.asking) void ask(folder);
  const mine = entry;
  mine.listeners.add(listener);
  return () => {
    mine.listeners.delete(listener);
    if (mine.listeners.size) return;
    if (mine.timer) clearTimeout(mine.timer);
    mine.off?.();
    folders.delete(folder);
  };
}

/** Empty when the Mesh is off, the folder is in no synced project, or this screen has no Mesh at all. */
function useAway(folder: string | null | undefined): Files {
  const key = folder && bridge()?.projectFiles ? folder : null;
  const sub = useCallback((l: () => void) => (key ? subscribe(key, l) : () => {}), [key]);
  return useSyncExternalStore(sub, () => (key ? folders.get(key)?.files ?? NONE : NONE));
}

/** The files under `folder`, keyed by their path inside it. */
export function useProjectFiles(folder: string | null | undefined): Files {
  const all = useAway(folder);
  return useMemo(() => {
    const under = new Map<string, AwayFile>();
    for (const [abs, f] of all) {
      const rel = folder ? inFolder(folder, abs) : null;
      if (rel) under.set(rel, f);
    }
    return under.size ? under : NONE;
  }, [all, folder]);
}

const isAbsolutePath = (p: string): boolean => /^([a-zA-Z]:\/|\/|~)/.test(p);

/** `path` is the file as a row or chip names it: inside the folder, or absolute. */
export function inFolder(folder: string, path: string): string | null {
  const p = path.replace(/\\/g, '/');
  const root = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  if (p.startsWith(`${root}/`)) return p.slice(root.length + 1);
  return isAbsolutePath(p) ? null : p.replace(/^\.\//, '');
}

/** A chat in a folder inside the project may name a file beside that folder, so `..` is followed. */
function absoluteOf(folder: string, path: string): string {
  const p = path.replace(/\\/g, '/');
  const out: string[] = [];
  for (const part of (isAbsolutePath(p) ? p : `${folder.replace(/\\/g, '/').replace(/\/+$/, '')}/${p}`).split('/')) {
    if (part === '..') out.pop();
    else if (part !== '.') out.push(part);
  }
  return out.join('/');
}

export function useProjectFile(folder: string | null | undefined, path: string | null | undefined): AwayFile | undefined {
  const files = useAway(folder);
  return folder && path ? files.get(absoluteOf(folder, path)) : undefined;
}

/** Asked only where there is a Mesh, so a tap elsewhere is not held up a step. */
export const hasProjectFiles = (): boolean => !!bridge()?.projectFiles;

export async function lookUpProjectFile(folder: string, path: string): Promise<{ file: AwayFile; absolute: string } | undefined> {
  const res = await bridge()?.projectFiles?.({ folder }).catch(() => null /* benign: the ordinary lookup then says what is there */);
  if (!res?.ok) return undefined;
  const absolute = absoluteOf(folder, path);
  const file = res.files.find((f) => absoluteOf(res.root, f.path) === absolute);
  return file ? { file: { ...file, root: res.root }, absolute } : undefined;
}

const askAll = (): Promise<unknown> => Promise.all([...folders.keys()].map(ask));
export async function getProjectFile(file: AwayFile): Promise<void> {
  const res = await bridge()?.getProjectFile?.({ folder: file.root, path: file.path })
    ?.catch((cause) => { console.warn('[project-files] could not start a download', cause); return { ok: false }; });
  // a refused start changes nothing on screen, so it has to be said
  if (res && !res.ok) announce(`Couldn’t download ${file.path.split('/').pop()}.`, { durationMs: 5000, action: { label: 'Try again', onClick: () => void getProjectFile(file) } });
  await askAll();
}
export async function stopProjectFile(file: AwayFile): Promise<void> {
  await bridge()?.stopProjectFile?.({ folder: file.root, path: file.path });
  await askAll();
}

/** A file nobody has asked for starts downloading when it is opened, once: stopping it then sticks. */
export function useGetOnOpen(file: AwayFile | undefined, openKey: string): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new object per opened file
  const asked = useMemo(() => ({ done: false }), [openKey]);
  useEffect(() => {
    if (!file || asked.done) return;
    asked.done = true;
    if (file.state === 'not-here' && !file.hasOld) void getProjectFile(file);
  }, [file, asked]);
}
