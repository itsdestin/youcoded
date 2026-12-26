// Four looks for one empty list on a screen that has other things.
import type { ReactNode } from 'react';
import { Button } from '../../../components/ui';
import { NoteIcon } from '../../../components/Icons';

export type EmptyLook = 'row' | 'icon-row' | 'heading-button' | 'centered';

const NOTES = [['Meeting on Tuesday', 'Changed today'], ['Packing list', 'Changed yesterday'], ['Paint colors', 'Changed on Monday']];

/** The list above the empty one. */
export function NoteCards() {
  return (
    <section>
      <h2 className="text-base font-medium text-fg px-1 mb-2">Your notes</h2>
      <div className="grid sm:grid-cols-3 gap-3">
        {NOTES.map(([name, when]) => (
          <button key={name} type="button" className="layer-surface card-raised card-interactive p-4 text-left">
            <span className="block text-sm font-medium text-fg truncate">{name}</span>
            <span className="block text-xs text-fg-muted">{when}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

const LINE = 'No one has shared a note with you yet.';
const share = <Button size="sm" variant="secondary">Share a note</Button>;

const LOOKS: Record<EmptyLook, ReactNode> = {
  row: (
    <div className="rounded-xl border border-dashed border-edge-card px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="w-max min-w-0 grow-9999 text-sm text-fg-muted text-pretty">{LINE}</p>
      <div className="flex grow *:grow">{share}</div>
    </div>
  ),
  'icon-row': (
    <div className="layer-surface card-raised p-4 flex flex-wrap items-center gap-x-3 gap-y-3">
      <div className="w-max min-w-0 grow-9999 flex items-center gap-3">
        <span aria-hidden="true" className="shrink-0 inline-flex w-9 h-9 rounded-md bg-inset items-center justify-center text-fg-dim"><NoteIcon /></span>
        <span className="min-w-0">
          <span className="block text-sm font-medium text-fg">No shared notes yet</span>
          <span className="block text-xs text-fg-muted">Notes that people share with you show here.</span>
        </span>
      </div>
      <div className="flex grow *:grow">{share}</div>
    </div>
  ),
  'heading-button': <p className="px-1 text-sm text-fg-muted">{LINE}</p>,
  centered: (
    <div className="rounded-xl bg-inset/50 border border-edge-card p-5 flex flex-col items-center gap-3 text-center">
      <span aria-hidden="true" className="text-fg-dim"><NoteIcon className="w-6 h-6" /></span>
      <p className="text-sm text-fg-2 text-balance">{LINE}</p>
      {share}
    </div>
  ),
};

export function EmptyListLook({ look }: { look: EmptyLook }) {
  return (
    <div className="p-4 space-y-8">
      <NoteCards />
      <section>
        <div className="flex items-center gap-3 px-1 mb-2">
          <h2 className="flex-1 min-w-0 text-base font-medium text-fg">Shared with you</h2>
          {look === 'heading-button' && share}
        </div>
        {LOOKS[look]}
      </section>
    </div>
  );
}
