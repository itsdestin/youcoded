import type { ReactNode } from 'react';

/** Frosted bubble for a pending permission ask. Theme glass needs `bg-inset` to be a DESCENDANT
 *  of `.in-view`, not the same element; all asks use this wrapper. */
export function PendingAskBubble({ children }: { children: ReactNode }) {
  return (
    <div className="in-view flex justify-start px-4 py-0.5">
      <div className="assistant-bubble max-w-[85%] rounded-2xl rounded-bl-sm bg-inset px-5 py-3">
        {children}
      </div>
    </div>
  );
}
