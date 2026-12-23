import { createContext, useContext } from 'react';

/**
 * Whether this subtree's chat is on screen. Every open session keeps a ChatView mounted, so
 * clocks in hidden chats stand still while false. Defaults to true outside ChatView.
 */
export const OnScreenContext = createContext(true);

export function useOnScreen(): boolean {
  return useContext(OnScreenContext);
}
