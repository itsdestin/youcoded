import type { ReactNode } from 'react';
import { AskQueueProvider, type AskQueuePlace } from './queue-context';

/** Around the one request on show. Swallows a press that was aimed at the card it replaced. */
export function AskSlot({ place, children }: { place: AskQueuePlace; children: ReactNode }) {
  return (
    <AskQueueProvider value={place}>
      <div data-ask-slot onClickCapture={(e) => { if (performance.now() < place.readyAt) { e.preventDefault(); e.stopPropagation(); } }}>{children}</div>
    </AskQueueProvider>
  );
}
