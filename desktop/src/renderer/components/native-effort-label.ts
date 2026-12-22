import type { ChatEffort } from '../../shared/reasoning-types';

/** Status-bar words for thinking level: "auto" means a plain on/off model is On; Off reads
 *  "Thinking off"; "xhigh" is XHigh. */
export function nativeEffortLabel(chosen: ChatEffort): string {
  if (chosen === 'auto') return 'Thinking on';
  if (chosen === 'off') return 'Thinking off';
  if (chosen === 'xhigh') return 'XHigh effort';
  return `${chosen.charAt(0).toUpperCase()}${chosen.slice(1)} effort`;
}
