import { useState } from 'react';
import { OverlayPanel } from '../overlays/Overlay';
import { TextInput } from '../ui';

/** "Page 3 of 12": which page is showing, and type a number to jump to one. */
export function PdfPageNumber({ page, count, onJump }: { page: number; count: number; onJump: (page: number) => void }) {
  // Non-null only while being typed into, so scrolling never overwrites half a number.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <OverlayPanel layer={1} data-loupe-block data-pinned-control className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-0.5 text-xs text-fg-2">
      <span>Page</span>
      <TextInput
        size="sm"
        inputMode="numeric"
        aria-label="Page number"
        className="w-12 px-1 py-0.5 text-center tabular-nums"
        value={draft ?? String(page)}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, ''))}
        onBlur={() => setDraft(null)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          const n = Number(draft);
          if (n > 0) onJump(Math.min(n, count));
          setDraft(null);
          e.currentTarget.blur();
        }}
      />
      <span className="tabular-nums">of {count}</span>
    </OverlayPanel>
  );
}
