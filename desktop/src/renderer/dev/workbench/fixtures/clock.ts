// The ONE clock the workbench's made-up chats are dated from: today at 07:40 LOCAL. Not Date.now()
// (fixtures must replay identically) and not a fixed date (bubbles would print the date, not "7:40 AM").
// Built from local calendar fields, so DST and other zones draw the same pixels.
// 
// Fixtures reach up to ~14 h before the base and minutes after it. The page's "now" reads 08:00
// (clock-shim.ts), after every made-up time, so relative labels are stable.

const BASE_HOUR = 7;
const BASE_MINUTE = 40;
const NOW_HOUR = 8;
const NOW_MINUTE = 0;

/** The shared base for a given real "now": that local day at 07:40. */
function fixtureBase(now: number = Date.now()): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), BASE_HOUR, BASE_MINUTE).getTime();
}

export function fixtureNow(now: number = Date.now()): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), NOW_HOUR, NOW_MINUTE).getTime();
}

/** Fixed for the page's life, even past midnight. PURE lets a production bundle drop the call. */
export const FIXTURE_BASE = /* @__PURE__ */ fixtureBase();

export const at = (offsetMs: number): number => FIXTURE_BASE + offsetMs;

// .jsonl fixtures write times as millisecond OFFSETS from the base (negative = before). A number under a
// time key smaller than OFFSET_LIMIT is an offset, of either sign; larger ones are real epochs. The
// pattern tolerates the backslash of an escaped JSON string.
const OFFSET_LIMIT = 1e11;
const RELATIVE_TIME = /("(?:timestamp|startedAt|endedAt|at|scheduledFor)\\?":\s*)(-?\d+)/g;

export function rebaseFixtureTimes(text: string, base: number = FIXTURE_BASE): string {
  return text.replace(RELATIVE_TIME, (whole: string, key: string, num: string) =>
    Math.abs(Number(num)) < OFFSET_LIMIT ? `${key}${base + Number(num)}` : whole);
}
