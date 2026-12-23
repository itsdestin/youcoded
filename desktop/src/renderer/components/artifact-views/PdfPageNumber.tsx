import { useState } from 'react';
import { useEscInField } from '../../hooks/use-esc-close';
import { OverlayPanel } from '../overlays/Overlay';
import { TextInput } from '../ui';

/** "Page 3 of 12": which page is showing, and type a number to jump to one. */
export function PdfPageNumber({ page, count, onJump, below }: { page: number; count: number; onJump: (page: number) => void;
  /** Sit under the zoom control instead of beside it. */
  below?: boolean }) {
  // Non-null only while being typed into, so scrolling never overwrites half a number.
  const [draft, setDraft] = useState<string | null>(null);
  // Escape leaves the box; without this it closed the file behind it.
  const [field, setField] = useState<HTMLInputElement | null>(null);
  useEscInField(field !== null, () => field?.blur());
  return (
    <OverlayPanel layer={1} data-loupe-block data-pinned-control className={`absolute ${below ? 'top-12' : 'top-2'} left-2 flex items-center gap-1.5 px-2 py-0.5 text-xs text-fg-2`}>
      <span>Page</span>
      <TextInput
        size="sm"
        inputMode="numeric"
        aria-label="Page number"
        className="w-14 text-center"
        value={draft ?? String(page)}
        onFocus={(e) => { setField(e.currentTarget); e.currentTarget.select(); }}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, ''))}
        onBlur={() => { setDraft(null); setField(null); }}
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
