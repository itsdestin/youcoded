// The Antigravity plan's limits, as `agy usage --json` reports them, in the shape the status bar and the usage card already draw.
// WHY groups: Antigravity has no single 5-hour and weekly limit. Each GROUP of models has its own pair ("Gemini Models", "Claude and
// GPT models"), so which numbers are right depends on the model the chat is on. Keep free of Node/Electron imports (main + renderer).
import { formatDayLong, formatTime12 } from './time-format';

/** `utilization` = percent USED, 0-100 (the app's convention), or null when Antigravity named the limit without a number; `resets_at` = '' when Antigravity gave no reset time (an untouched limit). */
export interface AgyUsageWindow { utilization: number | null; resets_at: string }
export interface AgyUsageGroup { name: string; models: string[]; five_hour?: AgyUsageWindow; seven_day?: AgyUsageWindow }
export type AgyUsage = AgyUsageGroup[];

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The group a model family (agy's own name, e.g. "Gemini 4 Neon") belongs to. Null when unknown: showing another group's numbers would be a lie. */
export function agyGroupFor(usage: AgyUsage | null | undefined, familyName: string | null | undefined): AgyUsageGroup | null {
  if (!Array.isArray(usage) || !familyName) return null;
  return usage.find((g) => g.models.some((m) => same(m, familyName))) ?? null;
}

/** Drop every window whose reset has passed: that number describes a limit that has since been refilled. Null when nothing is left to show. */
export function pruneAgyUsage(usage: AgyUsage | null, now: number): AgyUsage | null {
  const live = (w?: AgyUsageWindow) => (w && !(Date.parse(w.resets_at) <= now) ? w : undefined); // an unknown reset is NaN: kept
  const kept = (usage ?? []).flatMap(({ name, models, five_hour, seven_day }) => {
    const five = live(five_hour), week = live(seven_day);
    return five || week ? [{ name, models, ...(five ? { five_hour: five } : {}), ...(week ? { seven_day: week } : {}) }] : [];
  });
  return kept.length ? kept : null;
}

/**
 * The sentence for a used-up limit, or null when neither window is used up right now. Worded like ChatGPT's card (chatgpt-types.ts).
 * WHY the weekly window first: when both are gone, the 5-hour reset would not help; the weekly one is the real wait.
 * WHY a window past its reset is skipped: the saved reading is then out of date and no longer proves anything.
 */
export function agyLimitMessage(group: AgyUsageGroup | null, now: number): string | null {
  if (!group) return null;
  for (const [label, win] of [['weekly', group.seven_day], ['5-hour', group.five_hour]] as const) {
    if (!win || win.utilization === null || win.utilization < 100) continue;
    const t = Date.parse(win.resets_at);
    if (Number.isFinite(t) && t <= now) continue;
    const when = Number.isFinite(t) ? ` (Resets ${label === 'weekly' ? `${formatDayLong(new Date(t))} ` : ''}@ ${formatTime12(new Date(t))})` : '';
    return `You have reached Antigravity's ${label} limit for ${group.name}${when}.`;
  }
  return null;
}

/** Recognises the sentence above, so the error card can offer another model instead of a Try again that cannot work. */
export function isAgyLimitMessage(message: string | null | undefined): boolean {
  return !!message && /^You have reached Antigravity's (weekly|5-hour) limit/.test(message);
}
