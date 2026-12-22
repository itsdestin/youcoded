import type { ReactNode, RefObject } from 'react';
import { BROAD_ALLOW_COLORS } from './FullAutoStops';

/**
 * A comment tool reaching outside the chat's project: ToolCard's Yes / Always / No row with the
 * middle renamed. ToolCard owns the answers and key walk.
 */
export function OutsideCommentsAsk({ inset, responding, focusIdx, buttonsRef, pad, ring, unconfirmedNote, onChoose }: {
  inset: boolean;
  responding: boolean;
  focusIdx: number;
  buttonsRef: RefObject<(HTMLButtonElement | null)[]>;
  pad: string;
  ring: string;
  unconfirmedNote: ReactNode;
  /** Keyboard-walk order. */
  onChoose: (index: number) => void;
}) {
  return (
    <div className={inset ? 'space-y-1.5' : 'px-3 py-2 border-t border-edge bg-inset/30 space-y-1.5'}>
      {/* A whole button wraps to the next row; a label never splits. */}
      <div className="flex flex-wrap items-center gap-2">
        {([
          ['Yes', 'bg-green-400/60 hover:bg-green-400/80 text-green-100'],
          ['Allow for this chat', BROAD_ALLOW_COLORS],
          ['No', 'bg-red-400/60 hover:bg-red-400/80 text-red-100'],
        ] as const).map(([label, colors], i) => (
          <button
            key={label}
            ref={el => { buttonsRef.current[i] = el; }}
            disabled={responding}
            onClick={() => onChoose(i)}
            className={`px-3 ${pad} text-xs font-medium rounded-lg whitespace-nowrap ${colors} transition-colors disabled:opacity-50 ${focusIdx === i ? ring : ''}`}
          >
            {label}
          </button>
        ))}
      </div>
      {/* Word/Excel keep comments inside the file; others are kept apart. */}
      <p className="text-3xs text-fg-muted leading-relaxed">
        This file is outside this chat&apos;s project. Allow for this chat covers comments on any outside file until the chat ends. Word and Excel comments are saved inside the file; other files are never changed.
      </p>
      {unconfirmedNote}
    </div>
  );
}
