// One cut for text an engine must not take whole: the device voice (renderer) and the built-in voice's process (main) both use it.
/** Cuts one sentence into parts no longer than an engine takes at once, at spaces where it can (same rule as PhoneVoice.kt's splitForSpeech). */
export function splitForSpeech(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const at = rest.lastIndexOf(' ', max);
    if (at <= 0) { out.push(rest.slice(0, max)); rest = rest.slice(max); } else { out.push(rest.slice(0, at)); rest = rest.slice(at + 1); }
  }
  if (rest) out.push(rest);
  return out;
}
