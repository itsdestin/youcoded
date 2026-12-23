// A quiet note when a page's code differs from what was approved. Not a gate: the page reaches
// only what was approved; dismissing records the current code and can never widen that.
import React, { useState } from 'react';
import type { PageSummary, PagesBridge } from '../../../shared/pages-types';
import { CloseButton, Tooltip } from '../ui';
import { publishPages } from './use-pages';

export function PageCodeChanged({ page }: { page: PageSummary }) {
  const [busy, setBusy] = useState(false);
  if (!page.codeChanged) return null;

  const dismiss = async () => {
    const b = (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
    if (!b?.approve || busy) return;
    setBusy(true);
    try {
      const r = await b.approve(page.id, {});
      if (r.ok) publishPages(r.pages);
    } finally { setBusy(false); }
  };

  return (
    <span
      // In a narrow header its words are cut short, and below 900px it waits for more room.
      className="flex items-center gap-1 min-w-11 overflow-hidden text-xs font-normal text-fg-muted in-data-[page-band-notes]:max-[900px]:hidden"
      data-page-code-changed
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <span aria-hidden="true" className="text-fg-faint">·</span>
      <Tooltip text="Code changed since you allowed this. Its connections are the same, so it still reaches only what you allowed." placement="bottom">
        <span className="min-w-0 truncate">
          <span className="max-lg:hidden">Code changed since you allowed this</span>
          <span className="lg:hidden">Code changed</span>
        </span>
      </Tooltip>
      <CloseButton onClick={() => { void dismiss(); }} label="Dismiss the code-changed note" className="w-6 h-6" />
    </span>
  );
}
