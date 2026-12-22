// Used by both main and renderer, so no Node-only imports.

export interface Announcement {
  message: string | null;
  fetched_at: string;
  expires?: string;
}

// Local date, zero-padded, so a string comparison with announcements.txt's date prefix works.
function todayYYYYMMDD(): string {
  const d = new Date();
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  );
}

// expires == today is still visible; it drops off at local midnight. No expiry means never expired.
export function isExpired(expires: string | null | undefined): boolean {
  if (!expires) return false;
  return expires < todayYYYYMMDD();
}

// The announcement text comes from a file on GitHub and is printed RAW by the terminal statusline, where an escape sequence
// could retitle the window, draw a fake link or write the clipboard. Strip escape sequences first (so their payload goes too),
// then control characters and text-direction overrides, and cap the length.
export const MAX_ANNOUNCEMENT_LENGTH = 300;
export function sanitizeAnnouncementText(input: string): string {
  return String(input ?? '')
    // OSC: ESC ] ... terminated by BEL or ESC \ (or end of text if unterminated)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    // 8-bit OSC introducer (U+009D) up to its terminator
    .replace(/\u009d[^\u0007\u009c]*(?:\u0007|\u009c)?/g, '')
    // CSI: ESC [ params intermediates final
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]/g, '')
    // DCS / SOS / PM / APC strings: ESC P|X|^|_ ... ESC \
    .replace(/\u001b[PX^_][^\u001b]*(?:\u001b\\)?/g, '')
    // any other two-character escape
    .replace(/\u001b[@-_]/g, '')
    // whatever control characters are left, plus bidi overrides/isolates
    .replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ANNOUNCEMENT_LENGTH);
}
