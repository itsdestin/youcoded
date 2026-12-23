// A bare "2m" and a refresh button in a connected page's band. A failed update says so without
// guessing a cause.
import React, { useEffect, useState } from 'react';
import type { PageSummary, PagesBridge } from '../../../shared/pages-types';
import { Button, Tooltip } from '../ui';
import { publishPages } from './use-pages';

/** Skips ticks while hidden (tests/visible-intervals). */
function useClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function age(iso: string, now: number): string {
  const m = Math.floor((now - new Date(iso).getTime()) / 60_000);
  if (!Number.isFinite(m) || m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export function PageFreshness({ page, onRefresh }: { page: PageSummary; onRefresh?: () => void }) {
  const now = useClock();
  const [busy, setBusy] = useState(false);
  const r = page.refresh;
  // A page that shows a folder has nothing to say about age, but new files still need a way in. One that only
  // opens files you pick has nothing to re-read.
  const folder = !!page.connections?.some((c) => c.kind === 'files' && c.approved && (c.level === 'folder' || c.level === 'all'));
  if (!r && !folder) return null;

  const refresh = async () => {
    if (busy) return;
    // The page refetches (it gets `youcoded:refresh`); this comes first and works even with no
    // host `refresh`.
    onRefresh?.();
    if (!r) return;
    const b = (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
    if (!b?.refresh) return;
    setBusy(true);
    try { publishPages(await b.refresh(page.id)); } finally { setBusy(false); }
  };

  const words = !r ? '' : busy ? 'Updating…'
    : r.failed ? "Couldn't update"
    : r.at ? age(r.at, now) : 'Not updated yet';

  return (
    // In a narrow header the words are cut short; Try again never is.
    <span className="flex items-center gap-1 min-w-11 overflow-hidden text-xs font-normal text-fg-muted" data-page-freshness={r?.failed ? 'failed' : 'ok'} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      {words && <span aria-hidden="true" className="shrink-0 text-fg-faint">·</span>}
      {words && <span className="min-w-0 truncate">{words}</span>}
      {/* A half-width window has no room for the age too. A phone wraps instead. */}
      {r?.failed && r.at && !busy && <span className="shrink-0 text-fg-faint in-data-[page-band-notes]:max-md:hidden">· {age(r.at, now)}</span>}
      <Tooltip text={r?.failed ? 'Try again' : 'Update now'} placement="bottom">
        <Button
          size="icon-sm"
          variant="ghost"
          onClick={() => { void refresh(); }}
          aria-label={r?.failed ? `Try updating ${page.name} again` : `Update ${page.name} now`}
          className="w-6 h-6 shrink-0"
        >
          <svg className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7" />
          </svg>
        </Button>
      </Tooltip>
    </span>
  );
}
