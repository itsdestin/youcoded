// The reference pill in a SENT bubble (UserMessage.tsx). Its twin is DraftChip (InputBar.tsx):
// same look before and after sending. A tag, so `sm` radius and neutral text (G-14). On the
// accent bubble the tint comes from --on-accent, readable on every theme.
import { useState } from 'react';
import { dispatchRefHover, type ComposeRef } from '../context-menu/compose-ref';
import { Tooltip } from '../ui';

interface Props {
  ref_: ComposeRef;
  /** Doc-kind refs: jump to the referenced span if that file is open. */
  onJump?: (ref: ComposeRef) => void;
  /** 'on-accent' inside the sent user bubble (bg-accent). */
  tone?: 'default' | 'on-accent';
}

export function TokenPill({ ref_, onJump, tone = 'default' }: Props) {
  // Chat chips too: they light up their message (chat-ref-highlight.ts).
  const clickable = !!onJump;
  const base = tone === 'on-accent' ? 'var(--on-accent)' : 'var(--accent)';
  // Hover lights the source text in an open viewer and deepens the fill.
  const [hover, setHover] = useState(false);
  return (
    <Tooltip text={ref_.url ?? (ref_.fileName ? `${ref_.label} · ${ref_.fileName}` : ref_.label)}>
      <span
        className={`rounded-sm px-1 py-0.5 select-none whitespace-nowrap ${tone === 'on-accent' ? 'text-on-accent' : 'text-fg'}`}
        style={{
          backgroundColor: `color-mix(in srgb, ${base} ${hover ? 36 : 22}%, transparent)`,
          boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${base} 50%, transparent)`,
          ...(clickable ? { cursor: 'pointer' } : null),
        }}
        onClick={clickable ? () => onJump?.(ref_) : undefined}
        onMouseEnter={clickable ? () => { setHover(true); dispatchRefHover(ref_); } : undefined}
        onMouseLeave={clickable ? () => { setHover(false); dispatchRefHover(null); } : undefined}
      >
        {ref_.label}
      </span>
    </Tooltip>
  );
}
