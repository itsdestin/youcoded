/**
 * @name Empty, loading and full-screen error
 * @kind surface template
 * @job What shows when there is nothing yet, nothing picked, something still loading, or a whole screen that can’t load.
 * @picture template/first-time, template/nothing-picked, template/loading, template/screen-error, template/empty-list
 * @instead A small error box at the top of an empty screen, a button on the nothing-picked line, or a blank screen while loading
 * @surfaces pages#empty, library#empty, library#load-failed
 * @dont dont/empty-loading-error
 * @question Destin has not said whether a plain empty list (template/empty-list) should look like the first-time card.
 */
import { Button, EmptyState, LoadingState, ScreenError } from '../../../components/ui';
import { NoteIcon } from '../../../components/Icons';

/** The first time someone opens something. */
export function FirstTimeCard({ onStart }: { onStart: () => void }) {
  return (
    <div className="flex-1 flex items-center justify-center max-sm:items-start px-2 py-8 min-h-0">
      <div className="w-full max-w-xl bg-panel border border-edge rounded-lg p-5 sm:p-6 flex flex-col items-center text-center gap-4 sm:flex-row sm:items-start sm:text-left">
        <span aria-hidden="true" className="shrink-0 inline-flex w-16 h-16 rounded-lg bg-inset border border-edge-dim items-center justify-center text-fg-dim">
          <NoteIcon className="w-8 h-8" />
        </span>
        <div className="min-w-0 flex-1 flex flex-col gap-3 items-center sm:items-start">
          <h3 className="text-base font-semibold text-fg leading-snug">Keep your notes in one place</h3>
          <p className="text-sm text-fg-2 leading-relaxed">Write notes here, or ask the assistant to save one from any conversation.</p>
          <Button className="w-full" onClick={onStart}>Write a note</Button>
        </div>
      </div>
    </div>
  );
}

/** A preview with nothing chosen beside it. */
export function NothingPicked() {
  return <div className="flex-1 flex items-center justify-center"><EmptyState message="Pick a note to read it here." /></div>;
}

export function LoadingNotes() {
  return <LoadingState what="notes" />;
}

/** Nothing on the screen could load. */
export function NotesScreenError({ details, onRetry }: { details: string; onRetry: () => void }) {
  return <ScreenError title="Your notes couldn’t be loaded" message="Nothing was deleted." details={details} onRetry={onRetry} />;
}

/** One list with nothing in it, on a screen that has other things. */
export function EmptyNotesList({ onStart }: { onStart: () => void }) {
  return (
    <section>
      <h2 className="text-base font-medium text-fg px-1 mb-2">Shared with you</h2>
      <EmptyState message="No one has shared a note with you yet." action={{ label: 'Share a note', onClick: onStart }} />
    </section>
  );
}
