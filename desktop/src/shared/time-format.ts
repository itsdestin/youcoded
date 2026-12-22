// Clock and day formatting for reset times, shared by main and renderer. Hand-rolled because `toLocaleTimeString` follows
// the locale ("18:43"), which would disagree with the status chip's "6:43pm".

/** "6:43pm" — the status bar's reset format. */
export function formatTime12(d: Date): string {
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  return `${h}:${m.toString().padStart(2, '0')}${ampm}`;
}

/** Full day names, used by both the status bar's 7-day chip and the ChatGPT limit card. */
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function formatDayLong(d: Date): string {
  return DAY_NAMES[d.getDay()];
}

/** "Oct 3" — for a reset more than a week away, where a weekday alone is ambiguous. */
export const MONTH_NAMES_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function formatMonthDay(d: Date): string {
  return `${MONTH_NAMES_SHORT[d.getMonth()]} ${d.getDate()}`;
}
