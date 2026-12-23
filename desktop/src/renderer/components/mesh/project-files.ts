// The files of a synced project that are not (wholly) on this device, asked of the Mesh once per folder
// however many rows and chips show them. The Mesh sends nothing when a download moves, so this asks again.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { MeshBridge, MeshProjectFile } from '../../../shared/mesh-devices-types';

const bridge = (): MeshBridge | undefined => (window as any).claude?.mesh;

type Files = ReadonlyMap<string, MeshProjectFile>;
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
    const rows = res.ok ? res.files : [];
    const seen = JSON.stringify(rows);
    if (seen !== entry.seen) {
      entry.seen = seen;
      entry.files = rows.length ? new Map(rows.map((r) => [r.path, r])) : NONE;
      entry.listeners.forEach((l) => l());
    }
  }
  if (entry.timer) clearTimeout(entry.timer);
  // Asked again only while a download moves; otherwise when a screen opens or the Mesh's notices change.
  entry.timer = [...entry.files.values()].some((f) => f.state === 'downloading') ? setTimeout(() => void ask(folder), 1000) : null;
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

/** Empty when the Mesh is off, the folder is not synced, or this screen has no Mesh at all. */
export function useProjectFiles(folder: string | null | undefined): Files {
  const key = folder && bridge()?.projectFiles ? folder : null;
  const sub = useCallback((l: () => void) => (key ? subscribe(key, l) : () => {}), [key]);
  return useSyncExternalStore(sub, () => (key ? folders.get(key)?.files ?? NONE : NONE));
}

/** `path` is the file as a row or chip names it: inside the folder, or absolute. */
export function inFolder(folder: string, path: string): string | null {
  const p = path.replace(/\\/g, '/');
  const root = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  if (p.startsWith(`${root}/`)) return p.slice(root.length + 1);
  return /^([a-zA-Z]:\/|\/|~)/.test(p) ? null : p.replace(/^\.\//, '');
}

export function useProjectFile(folder: string | null | undefined, path: string | null | undefined): MeshProjectFile | undefined {
  const files = useProjectFiles(folder);
  const rel = folder && path ? inFolder(folder, path) : null;
  return rel ? files.get(rel) : undefined;
}

/** Asked only where there is a Mesh, so a tap elsewhere is not held up a step. */
export const hasProjectFiles = (): boolean => !!bridge()?.projectFiles;

export async function lookUpProjectFile(folder: string, path: string): Promise<MeshProjectFile | undefined> {
  const rel = inFolder(folder, path);
  const res = rel ? await bridge()?.projectFiles?.({ folder }).catch(() => null /* benign: the ordinary lookup then says what is there */) : null;
  return res?.ok ? res.files.find((f) => f.path === rel) : undefined;
}

export async function getProjectFile(folder: string, path: string): Promise<void> {
  await bridge()?.getProjectFile?.({ folder, path });
  await ask(folder);
}
export async function stopProjectFile(folder: string, path: string): Promise<void> {
  await bridge()?.stopProjectFile?.({ folder, path });
  await ask(folder);
}

/** The opened file. One nobody has asked for starts downloading, once: stopping it then sticks. One that
 *  cannot come yet is asked about while it is looked at, so it can open by itself. */
export function useGetOnOpen(folder: string, file: MeshProjectFile | undefined, openKey: string): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new object per opened file
  const asked = useMemo(() => ({ done: false }), [openKey]);
  useEffect(() => {
    if (!file || asked.done) return;
    asked.done = true;
    if (file.state === 'not-here' && !file.hasOld) void getProjectFile(folder, file.path);
  }, [folder, file, asked]);
  const waiting = file?.state === 'cant-now' || file?.state === 'no-room';
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void ask(folder), 5000);
    return () => clearInterval(timer);
  }, [folder, waiting]);
}
