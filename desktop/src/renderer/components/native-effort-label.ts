import type { ChatEffort } from '../../shared/reasoning-types';

/** The status bar's words for a built-in chat's thinking level ("High effort").
 *  WHY the special cases: "auto" only means a plain on/off model left on (the picker's "On"), Off reads
 *  "Thinking off" rather than "Off effort", and "xhigh" is written XHigh as in the picker. */
export function nativeEffortLabel(chosen: ChatEffort): string {
  if (chosen === 'auto') return 'Thinking on';
  if (chosen === 'off') return 'Thinking off';
  if (chosen === 'xhigh') return 'XHigh effort';
  return `${chosen.charAt(0).toUpperCase()}${chosen.slice(1)} effort`;
}
