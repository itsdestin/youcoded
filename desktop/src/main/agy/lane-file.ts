// How an Antigravity chat file is read. The file is add-only (it syncs between devices, and a rewrite there counts as a new copy):
// line 1 is written once, and later changes are lines of their own. Every reader goes through these two rules.
// WHY neither line has a `data` field: history pages only draw lines that have one, so an app without these rules drops them.
export const AGY_SET = 'agy-set';
export const AGY_IGNORE = 'agy-ignore';

/** What a later line may change. agy's own conversation id is deliberately absent: it never goes in the file. */
export const AGY_SETTINGS = ['title', 'model', 'effort', 'mode'] as const;
export type AgySettings = Partial<Record<(typeof AGY_SETTINGS)[number], string>>;

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);

/** The newest value of each setting named after line 1. */
export function laneSettings(lines: readonly unknown[]): AgySettings {
  const out: AgySettings = {};
  for (const line of lines) {
    const set = record(line)?.type === AGY_SET ? record(record(line)!.set) : null;
    if (!set) continue;
    for (const key of AGY_SETTINGS) if (typeof set[key] === 'string') out[key] = set[key] as string;
  }
  return out;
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
