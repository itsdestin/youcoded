// The last runs of an automation, kept short in its synced record so every device can list them: when, where, how it ended
// and why it did not run. Never a result: that stays on the device that ran it. Each device only ever replaces its own lines,
// so one that was overwritten by a device that had not heard of them is written again at the next look.
import type { AutomationOutcome, AutomationRun, AutomationWaiting } from '../../shared/automation-types';
import type { StoredRun } from './automation-store';
import { wordWhen } from './schedule';

export interface HistoryLine { id: string; at: number; by: string; outcome: AutomationOutcome; why?: string; ask?: AutomationWaiting }
/** A run waiting for the person, as the device running it words it. */
export interface Question { runId: string; ask: AutomationWaiting }
const KEPT = 10;

export function readHistory(text: unknown): HistoryLine[] {
  try {
    const v = JSON.parse(String(text)) as HistoryLine[];
    return Array.isArray(v) ? v.filter((l) => l && typeof l.id === 'string' && typeof l.at === 'number' && typeof l.by === 'string') : [];
  } catch { return []; /* benign: none yet, or unreadable */ }
}

export function mergeHistory(shared: HistoryLine[], self: string, mine: StoredRun[], question?: Question): HistoryLine[] {
  const own = mine.map((r): HistoryLine => ({
    // only a missed run's line is the app's own words; any other may quote a result
    id: r.id, at: r.startedAt, by: self, outcome: r.outcome, ...(r.outcome === 'missed' ? { why: r.summary.slice(0, 120) } : {}),
    ...(question?.runId === r.id ? { ask: { ...question.ask, ...(question.ask.detail ? { detail: question.ask.detail.slice(0, 600) } : {}) } } : {}),
  }));
  return [...shared.filter((l) => l.by !== self), ...own].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, KEPT);
}

interface Set { self: string; devices: { id: string; name: string }[]; online: string[] }

/** This device's runs and the others', newest first, each saying where it ran. */
export function historyRows(set: Set, shared: HistoryLine[], local: { at: number; run: AutomationRun }[], now: number): AutomationRun[] {
  const name = (id: string): string => set.devices.find((d) => d.id === id)?.name ?? 'another device';
  const where = (by: string, outcome: AutomationOutcome): Pick<AutomationRun, 'where'> => {
    if (outcome === 'missed') return {};
    const going = outcome === 'running' || outcome === 'waiting';
    return { where: going && by !== set.self && !set.online.includes(by) ? { waitingFor: name(by) } : { ranOn: name(by) } };
  };
  const rows = local.map(({ at, run }) => ({ at, run: { ...run, ...where(set.self, run.outcome) } }));
  for (const l of shared) {
    if (l.by === set.self) continue;
    rows.push({ at: l.at, run: { id: l.id, when: wordWhen(l.at, now), outcome: l.outcome, summary: l.why ?? '', tokens: 0, seconds: 0, ...where(l.by, l.outcome) } });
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

export function readUsed(text: unknown): Used {
  try {
    const v = JSON.parse(String(text)) as [string, string, number, number, number][];
    return Object.fromEntries(v.filter((r) => typeof r[1] === 'string' && typeof r[2] === 'number' && typeof r[3] === 'number').map(([d, day, runsToday, dollars, tokens]) => [d, { day, runsToday, dollars, tokens }]));
  } catch { return {}; /* benign: none yet, or unreadable */ }
}

export const ownUse = (c: Counts, now: number): Use => ({ runsToday: c.runsToday, dollars: c.dollars, tokens: c.tokens, day: dayOf(now) });

/** The higher of the two for each device, so a record that is behind never gives money back. */
export function mergeUsed(a: Used, b: Used): Used {
  const out: Used = { ...a };
  for (const [d, u] of Object.entries(b)) {
    const have = out[d];
    if (!have || month(u.day) > month(have.day)) { out[d] = u; continue; }
    if (month(u.day) < month(have.day)) continue;
    const day = u.day > have.day ? u.day : have.day;
    out[d] = { day, dollars: Math.max(u.dollars, have.dollars), tokens: Math.max(u.tokens, have.tokens), runsToday: Math.max(u.day === day ? u.runsToday : 0, have.day === day ? have.runsToday : 0) };
  }
  return out;
}

/** What the other devices have used this month, and run today. The run list counts too, when it says more. */
export function othersUse(used: Used, lines: HistoryLine[], self: string, now: number): Counts {
  const today = dayOf(now);
  const out = { runsToday: 0, dollars: 0, tokens: 0 };
  for (const d of new Set([...Object.keys(used), ...lines.map((l) => l.by)])) {
    if (d === self) continue;
    const u = used[d];
    if (u && month(u.day) === month(today)) { out.dollars += u.dollars; out.tokens += u.tokens; }
    out.runsToday += Math.max(u?.day === today ? u.runsToday : 0, lines.filter((l) => l.by === d && l.outcome !== 'missed' && l.outcome !== 'skipped' && l.outcome !== 'limit' && dayOf(l.at) === today).length);
  }
  return out;
}
