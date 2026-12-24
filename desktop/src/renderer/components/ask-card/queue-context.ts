import { createContext, useContext } from 'react';

/** Set by the chat's one-at-a-time queue around the card on show. */
export interface AskQueuePlace {
  /** "1 of 3"; undefined for a lone card. */
  count?: string;
  /** performance.now() before which presses are ignored: this card just took another's place under the pointer. */
  readyAt: number;
}
const AskQueueContext = createContext<AskQueuePlace>({ readyAt: 0 });
export const AskQueueProvider = AskQueueContext.Provider;
export const useAskQueuePlace = () => useContext(AskQueueContext);
