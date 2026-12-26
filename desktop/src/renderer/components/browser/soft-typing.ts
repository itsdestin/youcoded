// Typing into the page with a phone's on-screen keyboard. It sends no usable keys: the text just changes (autocorrect
// rewrites a word, dictation adds one), so what changed is worked out from the field's text and sent as Backspaces and text.
import type { BrowserInputEvent } from '../../../shared/browser-types';

/** Always in the field, so Backspace has something to delete when the text on the page was typed earlier. */
export const TYPING_SEED = ' '.repeat(16);

/** What turns `before` into `after` on the page. */
export function typingSteps(before: string, after: string): BrowserInputEvent[] {
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  // Never cut a two-part character (an emoji) in half.
  if (same > 0 && /[\uD800-\uDBFF]/.test(before[same - 1])) same--;
  // A held Backspace takes the whole seed at once: that is one press, not sixteen.
  const typedGone = [...before.slice(Math.max(same, TYPING_SEED.length))].length;
  const back = typedGone + (same < TYPING_SEED.length ? 1 : 0);
  const steps: BrowserInputEvent[] = Array.from({ length: back }, () => ({ type: 'key', key: 'Backspace' }));
  after.slice(same).split('\n').forEach((line, i) => {
    if (i) steps.push({ type: 'key', key: 'Enter' });
    if (line) steps.push({ type: 'text', text: line });
  });
  return steps;
}
