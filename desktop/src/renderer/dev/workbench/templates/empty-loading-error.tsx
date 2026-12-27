/**
 * @name Empty, loading and full-screen error
 * @kind surface template
 * @job What shows when there is nothing yet, nothing picked, one empty list, something still loading, or a whole screen that can’t load.
 * @picture template/first-time, template/nothing-picked, template/loading, template/screen-error, template/empty-list
 * @instead Anything that stands for the whole screen left at its top, a small error box on an empty screen, centered words for one empty list among other things, a button on the nothing-picked line, or a blank screen while loading
 * @surfaces pages#empty, library#empty, library#load-failed
 * @dont dont/empty-loading-error
 * @approved yes
 */
import { Button, EmptyState, LoadingState, ScreenError } from '../../../components/ui';
import { NoteIcon } from '../../../components/Icons';

/** The first time someone opens something. */
export function FirstTimeCard({ title, text, action, onStart }: { title: string; text: string; action: string; onStart: () => void }) {
  return (
    <div className="flex-1 flex items-center justify-center px-2 py-8 min-h-0">
      <div className="w-full max-w-xl bg-panel border border-edge rounded-lg p-5 sm:p-6 flex flex-col items-center text-center gap-4 sm:flex-row sm:items-start sm:text-left">
        <span aria-hidden="true" className="shrink-0 inline-flex w-16 h-16 rounded-lg bg-inset border border-edge-dim items-center justify-center text-fg-dim">
          <NoteIcon className="w-8 h-8" />
        </span>
        <div className="min-w-0 flex-1 flex flex-col gap-3 items-center sm:items-start">
          <h3 className="text-base font-semibold text-fg leading-snug">{title}</h3>
          <p className="text-sm text-fg-2 leading-relaxed">{text}</p>
          <Button className="w-full" onClick={onStart}>{action}</Button>
        </div>
      </div>
    </div>
  );
}

/** The rows’ corner: the pane’s corner less the gap around them. */
const LIST_ROW = { borderRadius: 'calc(var(--radius-xl) - 0.5rem)' };

/** The list at the left of a screen; `current` is lit. */
export function NotesList({ notes, current, onPick }: { notes: string[]; current?: string; onPick: (note: string) => void }) {
  return (
    <div role="listbox" aria-label="Notes" className="flex flex-col gap-0.5">
      {notes.map((note) => (
        <button key={note} type="button" role="option" aria-selected={note === current} onClick={() => onPick(note)}
          style={LIST_ROW}
          className={`w-full text-left text-sm px-2.5 py-2 truncate transition-colors ${note === current ? 'bg-inset text-fg' : 'text-fg-2 hover:bg-inset hover:text-fg'}`}>
          {note}
        </button>
      ))}
    </div>
  );
}

/** The pane beside that list when nothing in it is picked. */
export function NothingPicked() {
  return <div className="flex-1 flex items-center justify-center"><EmptyState message="Pick a note to read it here." /></div>;
}

export function LoadingNotes() {
  return <div className="flex-1 flex items-center justify-center"><LoadingState what="notes" /></div>;
}

/** Nothing on the screen could load. */
export function NotesScreenError({ details, onRetry }: { details: string; onRetry: () => void }) {
  return (
    // In the middle on a phone; on a computer it keeps its own gap from the top.
    <div data-whole-screen className="flex-1 flex items-start max-sm:items-center">
      <ScreenError title="Your notes couldn’t be loaded" message="Nothing was deleted." details={details} onRetry={onRetry} />
    </div>
  );
}

/** One list with nothing in it, on a screen that has other things: a soft box where its first item would go. Without
 *  the wrapper, EmptyState is the centered line for a whole pane. */
export function EmptyNotesList({ onStart }: { onStart: () => void }) {
  return (
    <section>
      <h2 className="text-base font-medium text-fg px-1 mb-2">Shared with you</h2>
      <div data-empty-list>
        <EmptyState message="No one has shared a note with you yet." action={{ label: 'Share a note', onClick: onStart }} />
      </div>
    </section>
  );
}
