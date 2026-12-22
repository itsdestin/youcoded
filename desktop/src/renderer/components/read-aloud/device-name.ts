// What to call this device's own voices in the Read-aloud list.
// The page's user-agent, not the computer's platform: a phone browser's voices are the phone's.
// Order matters: an Android user-agent also says "Linux", and an iPad's says "Macintosh".
export function deviceEngineName(userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  if (/Android/i.test(userAgent)) return 'Android voices';
  if (/iPhone|iPad|iPod|Macintosh|Mac OS X/i.test(userAgent)) return 'Apple voices';
  if (/Windows/i.test(userAgent)) return 'Windows voices';
  return 'System voices';
}
