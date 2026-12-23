// A page's frame may not show pop-ups or download files (PageHost's sandbox), and the browser drops them without a
// word: a delete that "asks first" does nothing, an export saves nothing. The page reports each one and this says so.
import React from 'react';
import { Callout } from '../ui';

export type PageBlockedKind = 'alert' | 'confirm' | 'prompt' | 'download';

/** The words for one report, or null when it is not one. The page wrote `text`: one line, cut short, quoted. */
export function blockedWords(kind: unknown, text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const flat = text.replace(/\s+/g, ' ').trim();
  const said = flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
  const ask = ' Ask your assistant to change the page so it does this on the page itself.';
  if (kind === 'alert') return said ? `This page says: “${said}”` : null;
  if (kind === 'confirm') return `The page asked “${said}” in a pop-up YouCoded can’t show, so it got “No”.${ask}`;
  if (kind === 'prompt') return `The page asked “${said}” in a pop-up YouCoded can’t show, so it got no answer.${ask}`;
  if (kind === 'download') return `The page tried to download ${said ? `“${said}”` : 'a file'}. Pages can’t download files, so nothing was saved. Ask your assistant to save it another way.`;
  return null;
}

export function PageBlockedNotice({ words, onDismiss }: { words: string; onDismiss: () => void }) {
  return (
    <div className="absolute inset-x-0 top-0 z-10 p-3" data-page-blocked>
      {/* The warning tint is see-through: the plain surface under it keeps the page's words from showing through. */}
      <div className="bg-panel rounded-lg">
        <Callout tone="warning" role="status" compact onDismiss={onDismiss}>{words}</Callout>
      </div>
    </div>
  );
}
