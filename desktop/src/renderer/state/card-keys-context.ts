import { createContext, useContext } from 'react';

/**
 * Whether cards here may answer window-level keys (Enter, arrows, 1-9). Every open session keeps
 * a mounted ChatView, so without this Enter in one chat pressed buttons in hidden ones, even
 * saving Always-allow rules. Defaults true: surfaces outside ChatView are mounted only on screen.
 */
export const CardKeysLiveContext = createContext(true);

export function useCardKeysLive(): boolean {
  return useContext(CardKeysLiveContext);
}
