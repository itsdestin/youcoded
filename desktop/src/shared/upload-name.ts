// A phone's attachment lands in one temp folder as `<13-digit time>-<name>` (main/ipc/files.ts).
export const UPLOAD_DIR_NAME = 'claude-desktop-uploads';

export function isUploadedFile(p: string): boolean {
  return p.replace(/\\/g, '/').split('/').slice(-2)[0] === UPLOAD_DIR_NAME;
}

/** The file's name as its owner knows it. */
export function originalFileName(p: string): string {
  const base = p.replace(/\\/g, '/').split('/').pop() || p;
  return isUploadedFile(p) ? base.replace(/^\d{13}-(?=.)/, '') : base;
}
