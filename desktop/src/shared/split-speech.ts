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

/** Cuts text for the built-in voice into parts it can make quickly: at commas, semicolons, colons and dashes first, then at spaces. The FIRST part may be no longer than `firstMax` (sound
 *  starts fast), every later one no longer than `max`. WHY (real-engine check 2026-12-19): on a loaded machine a 220-character part took ~30 s to make, so the first sound must come from a short one. */
export function splitForEngine(text: string, firstMax: number, max: number): string[] {
  const clauses = text.match(/[^,;:\u2014\u2013]+[,;:\u2014\u2013]?\s*/g) ?? [text];
  const out: string[] = [];
  let cur = '';
  const limit = () => (out.length === 0 ? firstMax : max);
  const flush = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; };
  for (const c of clauses) {
    if ((cur + c).trim().length <= limit()) { cur += c; continue; }
    flush();
    if (c.trim().length <= limit()) { cur = c; continue; }
    // one clause alone is too long: cut it at spaces, the first piece to the current limit and the rest to `max`
    const first = splitForSpeech(c.trim(), limit())[0];
    out.push(first);
    const rest = c.trim().slice(first.length).trim();
    if (rest) { const more = splitForSpeech(rest, max); out.push(...more.slice(0, -1)); cur = more[more.length - 1]; }
  }
  flush();
  return out.length ? out : [text];
}
