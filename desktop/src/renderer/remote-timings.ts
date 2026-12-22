// How long a phone took to show a conversation, sent once per connection as a `remote:timings`
// line in the computer's desktop.log (describePhoneTimings). No reply or retry. `load` times
// from page start, `reconnect` from that connection's start.

type Marks = Record<string, number>;

const pageMarks: Marks = {};
let pageReported = false;
let conn: { start: number; marks: Marks; reported: boolean } | null = null;
/** When the page was last shown again or came back online. */
let wokeAt: number | null = null;

const now = () => Math.round(performance.now());

/** A page start step; first time only. */
export function markPage(name: string): void {
  if (!(name in pageMarks)) pageMarks[name] = now();
}

/** Shown again or online: the next connection reports the wait before it began (mostly the
*  wake check deciding the old socket is dead). */
export function markWake(): void {
  wokeAt = now();
}

export function startConnection(): void {
  const start = now();
  conn = { start, marks: {}, reported: false };
  if (wokeAt !== null && start - wokeAt < 15_000) conn.marks.waited = start - wokeAt;   // the longest wake check, with room
  wokeAt = null;
  markPage('connecting');
}

/** A connection step; first time only. */
export function markConnection(name: string): void {
  if (!conn || name in conn.marks) return;
  conn.marks[name] = now() - conn.start;
  if (!pageReported) markPage(name);
}

/** The browser's own load figures. */
function pageFacts(): { nav?: string; downloaded?: number; marks: Marks } {
  const marks: Marks = {};
  let nav: string | undefined;
  let downloaded = 0;
  try {
    const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (entry) {
      nav = entry.type;
      marks.page = Math.round(entry.responseEnd);
      downloaded += entry.transferSize || 0;
    }
    for (const r of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) downloaded += r.transferSize || 0;
    for (const [name, as] of [['yc:modules-evaluated', 'code'], ['yc:root-render', 'first-frame']] as const) {
      const m = performance.getEntriesByName(name)[0];
      if (m) marks[as] = Math.round(m.startTime);
    }
  } catch { /* an older browser: the steps below are still reported */ }
  return { nav, downloaded, marks };
}

/** The report once drawn (a frame after the first fill), or null if already sent. */
export function takeReport(): { kind: 'load' | 'reconnect'; nav?: string; downloaded?: number; marks: Marks } | null {
  if (!conn || conn.reported) return null;
  conn.reported = true;
  if (!pageReported) {
    pageReported = true;
    markPage('drawn');
    const facts = pageFacts();
    return { kind: 'load', nav: facts.nav, downloaded: facts.downloaded, marks: { ...facts.marks, ...pageMarks } };
  }
  conn.marks.drawn = now() - conn.start;
  return { kind: 'reconnect', marks: { ...conn.marks } };
}
