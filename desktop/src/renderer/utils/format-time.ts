/**
* Chat bubble time: "2:34 PM" today, "Yesterday at 2:34 PM", else the date ("Oct 3", with the
* year if not this year). Days are local calendar days.
*/
export function formatBubbleTime(timestamp: number): string {
  // Cached formatter: toLocaleTimeString builds one per call, and a streaming bubble calls this
  // 60+ times a second. A bad timestamp skips the cache (format() throws).
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  // A formatter fixes its zone, so rebuild on a zone change. Check NOW's offset, not the
  // message's, or messages either side of a DST change rebuild it every time.
  const now = Date.now();
  if (!bubbleTimeFormat || Math.abs(now - bubbleTimeCheckedAt) >= 60_000) {
    bubbleTimeCheckedAt = now;
    const today = new Date(now);
    const offset = today.getTimezoneOffset();
    if (!bubbleTimeFormat || offset !== bubbleTimeOffset) {
      bubbleTimeFormat = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
      bubbleDateFormat = new Intl.DateTimeFormat([], { month: 'short', day: 'numeric' });
      bubbleDateYearFormat = new Intl.DateTimeFormat([], { month: 'short', day: 'numeric', year: 'numeric' });
      bubbleTimeOffset = offset;
    }
    // "today" moves at midnight. From calendar fields, so a DST day is one day.
    todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    yesterdayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime();
    thisYear = today.getFullYear();
  }
  const time = bubbleTimeFormat.format(d);
  // Another device's slightly-ahead clock still reads as today.
  if (timestamp >= todayStart) return time;
  if (timestamp >= yesterdayStart) return `Yesterday at ${time}`;
  return (d.getFullYear() === thisYear ? bubbleDateFormat! : bubbleDateYearFormat!).format(d);
}
let bubbleTimeFormat: Intl.DateTimeFormat | null = null;
let bubbleDateFormat: Intl.DateTimeFormat | null = null;
let bubbleDateYearFormat: Intl.DateTimeFormat | null = null;
let bubbleTimeOffset = NaN;
let bubbleTimeCheckedAt = 0;
let todayStart = 0;
let yesterdayStart = 0;
let thisYear = 0;

/** Full local date and time for a hover hint. '' for a missing or unreadable time, so the
*  hint does not appear rather than saying "Invalid Date". */
export function formatFullDateTime(when: number | string | null | undefined): string {
  if (when == null || when === '') return '';
  const ms = typeof when === 'number' ? when : Date.parse(when);
  // 0 counts as missing; an out-of-range Date would make format() throw.
  if (!Number.isFinite(ms) || ms <= 0 || Number.isNaN(new Date(ms).getTime())) return '';
  // Cached, rebuilt on a time-zone change.
  const offset = new Date().getTimezoneOffset();
  if (!fullDateTimeFormat || offset !== fullDateTimeOffset) {
    fullDateTimeFormat = new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'short' });
    fullDateTimeOffset = offset;
  }
  return fullDateTimeFormat.format(ms);
}
let fullDateTimeFormat: Intl.DateTimeFormat | null = null;
let fullDateTimeOffset = NaN;

/** "just now", "5m ago", "3h ago", "2d ago", then a date. Epoch-ms or ISO string. */
export function formatRelativeTime(when: number | string): string {
  const ms = typeof when === 'number' ? when : Date.parse(when);
  if (!when || Number.isNaN(ms)) return '';
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

/** A kept version's time: "Today, 2:14 PM" / "Yesterday, 9:03 AM" / "12 Sep, 4:40 PM". */
export function formatVersionTime(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return `Today, ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}
