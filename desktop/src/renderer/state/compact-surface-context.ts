import { createContext, useContext } from 'react';

/**
 * Set inside the buddy's small chat window, where the shared chat components draw smaller.
 * `null` everywhere else. A context because the cards sit several components deep.
 */
export interface CompactSurface {
  /** How much room a reply's tool steps, sent files and skill cards take:
   *  'slim' = each as one borderless line; 'summary' = one line for the whole reply; 'hidden' = none, the text only. */
  tools: 'slim' | 'summary' | 'hidden';
  /** The person tapped a file in this small chat (never an automatic open). */
  onOpenFile?: () => void;
}

export const CompactSurfaceContext = createContext<CompactSurface | null>(null);

export function useCompactSurface(): CompactSurface | null {
  return useContext(CompactSurfaceContext);
}
