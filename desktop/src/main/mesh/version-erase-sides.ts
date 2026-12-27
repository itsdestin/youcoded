// Which side files go with a deleted version. Only three kinds ever can, each found through an id a line records: a helper's files, a saved tool result
// named by its call, and the Mesh's copy of an attached file. Everything else beside a chat (its memory, notes files, to-dos, plans) is the chat's and stays.
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import type { Refs } from './version-erase-text';

export type Sides = Map<string, string[]>;
/** How a side file is named between devices: nothing of the chat can be read out of it. */
export const sideHash = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 16);

interface Delegation { childId?: string; parentToolCallId?: string; activeToolCallId?: string }
/** What stands or falls together. `ids`: any of them in a line refers to it. `parent`: the helper that started it. */
export interface Group { keys: string[]; ids: string[]; parent: string | null }

const helperId = (key: string): string | null => {
  const [area, a, b] = key.split('/');
  if (area === 'helper' || area === 'report') return a.split('.')[0];
  if (area === 'side' && a === 'subagents' && b?.startsWith('agent-')) return b.slice(6).split('.')[0];
  return null;
};
async function json(file: string): Promise<unknown> {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; /* benign: gone, or not the shape we know */ }
}

/** `replaced`: set-aside copies of notes files. They can list a helper the current file no longer does. */
export async function groupsOf(sides: Sides, replaced: string[] = []): Promise<Map<string, Group>> {
  const groups = new Map<string, Group>();
  const group = (name: string, id: string): Group => {
    let g = groups.get(name);
    if (!g) groups.set(name, g = { keys: [], ids: id.length >= 6 ? [id] : [], parent: null });
    return g;
  };
  for (const [key, files] of sides) {
    const part = key.split('/');
    if (part[0] === 'att') { group(`att:${part[1]}`, part[1]).keys.push(key); continue; }
    if (part[0] === 'side' && part[1] === 'tool-results' && part.length === 3) { group(`result:${key}`, part[2].split('.')[0]).keys.push(key); continue; }
    const helper = helperId(key); if (!helper) continue;
    const g = group(helper, helper); g.keys.push(key);
    // a helper a reply was still waiting on is named by the lines only as the call that started it
    if (key.endsWith('.meta.json')) for (const f of files) {
      const id = (await json(f) as { toolUseId?: unknown } | null)?.toolUseId;
      if (typeof id === 'string' && id.length >= 6) g.ids.push(id);
    }
  }
  // (a notes file is the chat's and stays; only a removed helper's own entry in it goes)
  for (const [key, files] of [...sides, ['aside/delegations.json', replaced] as const]) if (key.endsWith('delegations.json')) {
    const owner = key.startsWith('helper/') ? helperId(key) : null;
    for (const f of files) for (const d of ((await json(f)) as { delegations?: Delegation[] } | null)?.delegations ?? []) {
      // a helper can be nothing but its entry (it failed before writing a file)
      if (typeof d?.childId !== 'string' || d.childId.length < 6) continue;
      const g = group(d.childId, d.childId);
      for (const t of [d.parentToolCallId, d.activeToolCallId]) if (typeof t === 'string' && t.length >= 6 && !g.ids.includes(t)) g.ids.push(t);
      g.parent ??= owner;
    }
  }
  return groups;
}

/** The side files and helpers to remove now: referred to by deleted lines (or named by another device: `flagged`) and by nothing that stays. */
export function doomed(groups: Map<string, Group>, refs: Refs, wentBefore: (id: string) => boolean, flagged: Set<string>): { keys: string[]; helpers: string[] } {
  const memo = new Map<string, boolean>();
  const goes = (name: string): boolean => {
    const known = memo.get(name); if (known !== undefined) return known;
    memo.set(name, false);
    const g = groups.get(name); if (!g) return false;
    const out = !g.ids.some((t) => refs.kept.has(t)) && (g.ids.some((t) => refs.gone.has(t) || wentBefore(t)) || [...g.keys, noteKey(name)].some((k) => flagged.has(sideHash(k))) || (g.parent !== null && goes(g.parent)));
    memo.set(name, out);
    return out;
  };
  const out = [...groups].filter(([name]) => goes(name));
  return { keys: out.flatMap(([, g]) => g.keys), helpers: out.map(([name]) => name).filter((n) => !n.includes(':')) };
}

/** Stands for a helper's entry when another device is told it went (that device may hold no file of the helper). */
export const noteKey = (helper: string): string => `note/${helper}`;

/** Rewrite a notes file without the entries of removed helpers, under the lock the app's own writes take. False: the lock was busy. */
export async function dropHelpers(file: string, gone: (childId: string) => boolean): Promise<boolean> {
  return mutateFileUnderLock(file, (onDisk) => {
    let j: { delegations?: Delegation[] } | null = null;
    try { j = onDisk === null ? null : JSON.parse(onDisk) as { delegations?: Delegation[] }; } catch { return null; /* benign: not the shape we know: left */ }
    if (!Array.isArray(j?.delegations)) return null;
    const left = j.delegations.filter((d) => typeof d?.childId !== 'string' || !gone(d.childId));
    return left.length === j.delegations.length ? null : JSON.stringify({ ...j, delegations: left }, null, 2);
  });
}
