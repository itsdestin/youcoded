// How an Antigravity chat file is read. The file is add-only (it syncs between devices, and a rewrite there counts as a new copy):
// line 1 is written once, and later changes are lines of their own. Every reader goes through these two rules.
// WHY line 1 is never tidied, even an older app's: rewriting a file that can be appended to at any moment can lose a message, and
// a rewrite that fails must not stop messages being saved.
// WHY neither line has a `data` field: history pages only draw lines that have one, so an app without these rules drops them.
import { createHash } from 'node:crypto';

export const AGY_SET = 'agy-set';
export const AGY_IGNORE = 'agy-ignore';

/** What a later line may change. agy's own conversation id is deliberately absent: it never goes in the file. */
export const AGY_SETTINGS = ['title', 'model', 'effort', 'mode'] as const;
export type AgySettings = Partial<Record<(typeof AGY_SETTINGS)[number], string>>;

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);

/**
 * Set when line 1 names agy's conversation id, which only an older app writes: it rewrote line 1 for every change it made, so
 * line 1 is newer than any change line that does not carry this mark (`from`) of exactly that line.
 */
export function olderLine1(line: unknown): string | null {
  const h = record(line);
  return h && 'acpSessionId' in h ? createHash('sha256').update(JSON.stringify(h)).digest('hex').slice(0, 16) : null;
}

/** The change lines that are newer than line 1 (`lines[0]`). */
function changeLines(lines: readonly unknown[]): Record<string, unknown>[] {
  const all = lines.map(record).filter((l): l is Record<string, unknown> => l?.type === AGY_SET);
  const mark = olderLine1(lines[0]);
  if (!mark) return all;
  const first = all.findIndex((l) => l.from === mark);
  return first < 0 ? [] : all.slice(first);
}

/** The newest value of each setting named after line 1. `lines[0]` is line 1. */
export function laneSettings(lines: readonly unknown[]): AgySettings {
  const out: AgySettings = {};
  for (const line of changeLines(lines)) {
    const set = record(line.set);
    if (!set) continue;
    for (const key of AGY_SETTINGS) if (typeof set[key] === 'string') out[key] = set[key] as string;
  }
  return out;
}

/** True once a later line says agy's conversation changed (a Clear, a fresh start): an older line 1's id is then finished with. */
export function line1IdRetired(lines: readonly unknown[]): boolean {
  return changeLines(lines).some((l) => l.newId === true);
}

/** The ids of messages the file says to leave out (agy refused them). */
function ignoredUuids(lines: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const line of lines) {
    const l = record(line);
    if (l?.type === AGY_IGNORE && typeof l.uuid === 'string') out.add(l.uuid);
  }
  return out;
}

/** ignoredUuids for raw file text: only the lines that can be one are parsed. */
export function ignoredInText(text: string): Set<string> {
  if (!text.includes(AGY_IGNORE)) return new Set();
  return ignoredUuids(text.split('\n').filter((l) => l.includes(AGY_IGNORE)).map((l) => { try { return JSON.parse(l) as unknown; } catch { return null; /* benign: a torn line says nothing */ } }));
}

/** The chat's events: everything after line 1 that is neither a change line nor a withdrawn message. */
export function laneEvents<T>(lines: readonly unknown[]): T[] {
  const ignored = ignoredUuids(lines);
  return lines.filter((line) => {
    const l = record(line);
    return !!l && typeof l.type === 'string' && l.type !== AGY_SET && l.type !== AGY_IGNORE && !(typeof l.uuid === 'string' && ignored.has(l.uuid));
  }) as T[];
}
