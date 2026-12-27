// upload-name.ts — the names of attached files: what every end of an upload accepts, and how a stored one reads back.
// clampUploadName makes a name that every end accepts (Destin, watching deck W-13, 2026-12-07: full parity).
// WHY by BYTES: a file system refuses a name over 255 BYTES, and a Japanese or Chinese name is 3 bytes a letter, so "200 characters" could still be refused (the upload hung or failed). The sender, the receiving router
// and the upload folder all shorten with this one function, keeping the extension, so the same name comes out everywhere.
/** At most this many bytes: leaves room for the timestamp prefix the upload folder adds, well inside 255. */
const UPLOAD_NAME_MAX_BYTES = 150;
const utf8 = (s: string): number => Buffer.byteLength(s, 'utf8');
// eslint-disable-next-line no-control-regex
const UNSAFE = /[/\\:*?"<>|\u0000-\u001f]/g;
export function clampUploadName(raw: unknown, maxBytes = UPLOAD_NAME_MAX_BYTES): string {
  const cleaned = String(raw || 'upload').replace(UNSAFE, '_');
  if (utf8(cleaned) <= maxBytes && cleaned.length <= 200) return cleaned || 'upload';
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && utf8(cleaned.slice(dot)) <= 16 ? cleaned.slice(dot) : '';
  const stem = ext ? cleaned.slice(0, dot) : cleaned;
  let out = ''; let bytes = 0;
  for (const ch of stem) { const b = utf8(ch); if (bytes + b > maxBytes - utf8(ext) || out.length >= 190) break; out += ch; bytes += b; }
  return (out + ext) || 'upload';
}

// A phone's attachment is stored as `<13-digit time>-<name>` in the app's upload folder (main/upload-store.ts).
// The older temp-folder name still counts: an unsent message can hold one from before the folder moved.
const UPLOAD_FILE = /(?:^|\/)(?:\.cache\/youcoded\/uploads|claude-desktop-uploads)\/[^/]+$/;

export function isUploadedFile(p: string): boolean {
  return UPLOAD_FILE.test(p.replace(/\\/g, '/'));
}

/** The file's name as its owner knows it. */
export function originalFileName(p: string): string {
  const base = p.replace(/\\/g, '/').split('/').pop() || p;
  return isUploadedFile(p) ? base.replace(/^\d{13}-(?=.)/, '') : base;
}
