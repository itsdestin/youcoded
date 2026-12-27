// The last runs of an automation, kept short in its synced record so every device can list them: when, where, how it ended
// and why it did not run. Never a result: that stays on the device that ran it. Each device only ever replaces its own lines,
// so one that was overwritten by a device that had not heard of them is written again at the next look.
import type { AutomationOutcome, AutomationRun, AutomationWaiting } from '../../shared/automation-types';
import type { StoredRun } from './automation-store';
import { wordWhen } from './schedule';

export interface HistoryLine { id: string; at: number; by: string; outcome: AutomationOutcome; why?: string; ask?: AutomationWaiting; k?: number; d?: number; s?: number }
/** A run waiting for the person, as the device running it words it. */
export interface Question { runId: string; ask: AutomationWaiting }
export const KEPT = 10;
export const SHOWN_DETAIL = 600;
const RESULT_BYTES = 2000;

/** What a finished run says, as the other devices show it. */
export interface Result { r: string; t: string; sk?: string[] }

export function packResult(run: StoredRun): string {
  let t = Buffer.from(run.summary).subarray(0, RESULT_BYTES).toString().replace(/\uFFFD+$/, '');
  if (t !== run.summary) t += '…';
  return JSON.stringify({ r: run.id, t, ...(run.skipped?.length ? { sk: run.skipped.slice(0, 5).map((x) => x.slice(0, 100)) } : {}) } satisfies Result);
}

const result = (v: unknown): v is Result => !!v && typeof (v as Result).r === 'string' && typeof (v as Result).t === 'string'
  && ((v as Result).sk === undefined || (Array.isArray((v as Result).sk) && (v as Result).sk!.every((x) => typeof x === 'string')));
const parsed = (text: unknown): unknown => { try { return JSON.parse(String(text)); } catch { return null; /* benign: empty or unreadable */ } };
/** This device's result fields, by slot. */
export const ownResults = (f: Record<string, string | boolean>): (Result | null)[] => Array.from({ length: KEPT }, (_, i) => { const v = parsed(f[`result${i}`]); return result(v) ? v : null; });
/** Every device's results. */
export function readResults(f: Record<string, string | boolean>): Result[] {
  const all = parsed(f.results);
  return (Array.isArray(all) ? all : ownResults(f)).filter(result);
}

const is = (v: unknown, type: 'string' | 'number'): boolean => v === undefined || typeof v === type;
const OUTCOMES: Record<AutomationOutcome, true> = { done: true, news: true, waiting: true, skipped: true, stopped: true, limit: true, missed: true, failed: true, running: true };
const asked = (a: AutomationWaiting): boolean => !!a && [a.runId, a.question, a.action, a.asked, a.until].every((x) => typeof x === 'string') && is(a.detail, 'string') && is(a.toolId, 'string');
/** Another device wrote it: a line with a part of the wrong kind is left out. */
const line = (l: HistoryLine): boolean => !!l && typeof l.id === 'string' && Number.isFinite(l.at) && typeof l.by === 'string' && Object.hasOwn(OUTCOMES, l.outcome)
  && is(l.why, 'string') && is(l.k, 'number') && is(l.d, 'number') && is(l.s, 'number') && (l.ask === undefined || asked(l.ask));
export function readHistory(text: unknown): HistoryLine[] {
  try {
    const v = JSON.parse(String(text)) as HistoryLine[];
    return Array.isArray(v) ? v.filter(line) : [];
  } catch { return []; /* benign: none yet, or unreadable */ }
}

export function mergeHistory(shared: HistoryLine[], self: string, mine: StoredRun[], question?: Question): HistoryLine[] {
  const own = mine.map((r): HistoryLine => ({
    // only a missed run's line is the app's own words; any other may quote a result
    id: r.id, at: r.startedAt, by: self, outcome: r.outcome, ...(r.outcome === 'missed' ? { why: r.summary.slice(0, 120) } : {}),
    // what it cost and took, once it has ended
    ...(r.tokens ? { k: r.tokens } : {}), ...(r.dollars !== undefined ? { d: r.dollars } : {}), ...(r.endedAt ? { s: Math.round((r.endedAt - r.startedAt) / 1000) } : {}),
    ...(question?.runId === r.id ? { ask: (question.ask.detail?.length ?? 0) > SHOWN_DETAIL ? { ...question.ask, detail: `${question.ask.detail!.slice(0, SHOWN_DETAIL)}…`, cut: true } : question.ask } : {}),
  }));
  return [...shared.filter((l) => l.by !== self), ...own].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, KEPT);
}

interface Set { self: string; devices: { id: string; name: string }[]; online: string[] }

/** This device's runs and the others', newest first, each saying where it ran. */
export function historyRows(set: Set, shared: HistoryLine[], local: { at: number; run: AutomationRun }[], now: number, results: Result[] = []): AutomationRun[] {
  const name = (id: string): string => set.devices.find((d) => d.id === id)?.name ?? 'another device';
  const where = (by: string, outcome: AutomationOutcome): Pick<AutomationRun, 'where'> => {
    if (outcome === 'missed') return {};
    const going = outcome === 'running' || outcome === 'waiting';
    return { where: going && by !== set.self && !set.online.includes(by) ? { waitingFor: name(by) } : { ranOn: name(by) } };
  };
  const rows = local.map(({ at, run }) => ({ at, run: { ...run, ...where(set.self, run.outcome) } }));
  for (const l of shared) {
    if (l.by === set.self) continue;
    const r = results.find((x) => x.r === l.id);
    rows.push({ at: l.at, run: { id: l.id, when: wordWhen(l.at, now), outcome: l.outcome, summary: r?.t ?? l.why ?? '', ...(r?.sk ? { skipped: r.sk } : {}), tokens: l.k ?? 0, seconds: l.s ?? 0, ...(l.d !== undefined ? { dollars: l.d } : {}), ...where(l.by, l.outcome) } });
  }
  return rows.sort((a, b) => b.at - a.at).map((r) => r.run);
}

// ---- what each device has used, for the daily and monthly limits ---------------------------------------------

export interface Counts { runsToday: number; dollars: number; tokens: number }
interface Use extends Counts { day: string }
export type Used = Record<string, Use>;

const pad = (n: number): string => String(n).padStart(2, '0');
const dayOf = (at: number): string => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const month = (day: string): string => day.slice(0, 7);

/** One spelling per content, so two devices do not rewrite each other's copy for ever. */
export const writeUsed = (u: Used): string => JSON.stringify(Object.keys(u).sort().map((d) => [d, u[d].day, u[d].runsToday, u[d].dollars, u[d].tokens]));

/** Only this month's: an older one no longer counts, and a later one was written by a wrong clock. */
export function readUsed(text: unknown, now = Date.now()): Used {
  try {
    const v = JSON.parse(String(text)) as [string, string, number, number, number][];
    return Object.fromEntries(v.filter((r) => typeof r[1] === 'string' && month(r[1]) === month(dayOf(now)) && typeof r[2] === 'number' && typeof r[3] === 'number').map(([d, day, runsToday, dollars, tokens]) => [d, { day, runsToday, dollars, tokens }]));
  } catch { return {}; /* benign: none yet, or unreadable */ }
}

export const ownUse = (c: Counts, now: number): Use => ({ runsToday: c.runsToday, dollars: c.dollars, tokens: c.tokens, day: dayOf(now) });

/** The higher of the two for each device, so a record that is behind never gives money back. */
export function mergeUsed(a: Used, b: Used): Used {
  const out: Used = { ...a };
  for (const [d, u] of Object.entries(b)) {
    const have = out[d];
    if (!have || month(u.day) !== month(have.day)) { out[d] = u; continue; }
    const day = u.day > have.day ? u.day : have.day;
    out[d] = { day, dollars: Math.max(u.dollars, have.dollars), tokens: Math.max(u.tokens, have.tokens), runsToday: Math.max(u.day === day ? u.runsToday : 0, have.day === day ? have.runsToday : 0) };
  }
  return out;
}

/** Every device together. For the others, the run list counts too when it says more. */
export function totalUse(used: Used, lines: HistoryLine[], self: string, now: number): Counts {
  const today = dayOf(now);
  const out = { runsToday: 0, dollars: 0, tokens: 0 };
  for (const d of new Set([...Object.keys(used), ...lines.map((l) => l.by)])) {
    const u = used[d];
    if (u && month(u.day) === month(today)) { out.dollars += u.dollars; out.tokens += u.tokens; }
    const listed = d === self ? 0 : lines.filter((l) => l.by === d && l.outcome !== 'missed' && l.outcome !== 'skipped' && l.outcome !== 'limit' && dayOf(l.at) === today).length;
    out.runsToday += Math.max(u?.day === today ? u.runsToday : 0, listed);
  }
  return out;
}
