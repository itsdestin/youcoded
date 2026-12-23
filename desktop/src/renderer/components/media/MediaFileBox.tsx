// The in-bubble file container shared by pictures and sounds. Its own file because MediaSound (the sound box)
// is imported by MediaResults.
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { ErrorState } from '../ui/states';

const G = ({ children, size = 14 }: { children: React.ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
// Icons.tsx has no picture mark.
const ImageGlyph = () => <G><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" /></G>;

/** The in-bubble container (DeliverablesCard's frame): icon | divider | name | detail ... actions. */
export function FileBox({ name, detail, right, icon, children, wrapDetail }: { name: string; detail?: string; /** A phone's second line wraps instead of being cut with "…" (a line whose end carries the news, like "too large to play here"). */ wrapDetail?: boolean; right?: React.ReactNode; icon?: React.ReactNode; /** A second row inside the same box (the sound's player). */ children?: React.ReactNode }) {
  // On a phone, name over "maker · cost", so neither is cut.
  const narrow = useNarrowViewport();
  return (
    <div className="mt-2 rounded-lg border border-edge bg-well overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-1.5 select-none">
        <span className="shrink-0 inline-flex text-fg-dim">{icon ?? <ImageGlyph />}</span>
        <span aria-hidden className="w-px h-3.5 bg-edge shrink-0" />
        {narrow ? (
          <span className="flex-1 min-w-0 flex flex-col">
            <span className="text-xs font-medium text-fg-2 truncate">{name}</span>
            {detail && <span className={wrapDetail ? 'text-2xs text-fg-muted' : 'text-2xs text-fg-muted truncate'}>{detail}</span>}
          </span>
        ) : (
          <>
            <span className="text-xs font-medium text-fg-2 shrink-0 max-w-48 truncate">{name}</span>
            {detail ? <span className="text-xs text-fg-muted truncate flex-1 min-w-0">· {detail}</span> : <span className="flex-1" />}
          </>
        )}
        {right && <span className="flex items-center gap-1 shrink-0">{right}</span>}
      </div>
      {children}
    </div>
  );
}

/** A file whose load broke on the way (not the same as not being on the computer). */
export function LoadFailed({ what, onRetry }: { what: 'picture' | 'sound' | 'video'; onRetry: () => void }) {
  return <ErrorState className="mt-2" variant="inline" message={`This ${what} couldn’t be loaded.`} onRetry={onRetry} />;
}

// The speaker mark of the sound box (Lucide volume-2).
export const SpeakerGlyph = () => <G><path d="M11 5 6 9H2v6h4l5 4V5Z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" /></G>;
