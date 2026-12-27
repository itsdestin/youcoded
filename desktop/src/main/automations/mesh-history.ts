// The last runs of an automation, kept short in its synced record so every device can list them: when, where, how it ended
// and why it did not run. Never a result: that stays on the device that ran it. Each device only ever replaces its own lines,
// so one that was overwritten by a device that had not heard of them is written again at the next look.
import type { AutomationOutcome, AutomationRun } from '../../shared/automation-types';
import type { StoredRun } from './automation-store';
import { wordWhen } from './schedule';

export interface HistoryLine { id: string; at: number; by: string; outcome: AutomationOutcome; why?: string }
const KEPT = 10;

export function readHistory(text: unknown): HistoryLine[] {
  try {
    const v = JSON.parse(String(text)) as HistoryLine[];
    return Array.isArray(v) ? v.filter((l) => l && typeof l.id === 'string' && typeof l.at === 'number' && typeof l.by === 'string') : [];
  } catch { return []; /* benign: none yet, or unreadable */ }
}

export function mergeHistory(shared: HistoryLine[], self: string, mine: StoredRun[]): HistoryLine[] {
  const own = mine.map((r): HistoryLine => ({
    // only a missed run's line is the app's own words; any other may quote a result
    id: r.id, at: r.startedAt, by: self, outcome: r.outcome, ...(r.outcome === 'missed' ? { why: r.summary.slice(0, 120) } : {}),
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
