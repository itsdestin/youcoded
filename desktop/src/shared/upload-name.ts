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
