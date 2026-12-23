// Where this screen loads a theme's picture files from. The computer's window and the Android app read theme-asset://
// themselves; a screen paired to a computer asks that computer over http.

let base: string | null = null;

/** From the handshake; null when the computer sends none (an older one, or this screen owns its backend). */
export function setThemeFilesBase(next: string | null): void { base = next; }

/** Any theme-asset:// address in `text` (one URL, or a whole stylesheet) as one this screen can load. */
export function loadableThemeAddress(text: string): string {
  return base === null ? text : text.split('theme-asset://').join(base);
}
