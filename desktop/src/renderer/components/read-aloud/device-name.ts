// What to call this device's own voices in the Read-aloud list (2026-12-20, owner: "labelled appropriately as apple tts, windows tts, android/google tts").
// WHY the page's own user-agent and not the computer's platform: in a phone browser connected to a computer, the voices are the PHONE's, and only the page knows what it is.
// Order matters: an Android page's user-agent also says "Linux", and a Mac's says "Macintosh" while an iPad's says it too.
export function deviceEngineName(userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  if (/Android/i.test(userAgent)) return 'Android voices';
  if (/iPhone|iPad|iPod|Macintosh|Mac OS X/i.test(userAgent)) return 'Apple voices';
  if (/Windows/i.test(userAgent)) return 'Windows voices';
  return 'System voices';
}
