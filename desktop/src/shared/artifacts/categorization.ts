// Splits files into 'document' (things a non-developer can open and understand) and 'code' (everything else).
// Unknown extensions default to 'code', so "Documents and Mockups" holds only things we are confident about.

export type ArtifactCategory = 'document' | 'code';

// Lowercase, no leading dot. html, svg and csv count as documents (previewable, readable); json/yaml/toml are config, so 'code'.
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'md', 'markdown', 'txt', 'rtf',
  'doc', 'docx', 'xls', 'xlsx', 'csv', 'tsv', 'ppt', 'pptx',
  'pdf',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif',
  'html', 'htm',
]);

export function categorizeArtifact(path: string): ArtifactCategory {
  if (!path) return 'code';
  const lastSlash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const filename = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const lastDot = filename.lastIndexOf('.');
  // No extension, or leading-dot dotfile (e.g. .gitignore) → code
  if (lastDot <= 0) return 'code';
  const ext = filename.slice(lastDot + 1).toLowerCase();
  return DOCUMENT_EXTENSIONS.has(ext) ? 'document' : 'code';
}

// A finer split for the Project View type filter and card labels. Every path lands in exactly ONE group.
export type FileTypeGroup = 'document' | 'image' | 'sheet' | 'code';

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif',
]);
const SHEET_EXTENSIONS: ReadonlySet<string> = new Set(['xls', 'xlsx', 'csv', 'tsv']);

export function fileTypeGroup(path: string): FileTypeGroup {
  if (categorizeArtifact(path) === 'code') return 'code';
  // A document: refine by extension.
  const lastSlash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const filename = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (SHEET_EXTENSIONS.has(ext)) return 'sheet';
  return 'document';
}

const GROUP_LABELS: Record<FileTypeGroup, string> = {
  document: 'Document', image: 'Image', sheet: 'Spreadsheet', code: 'Code',
};
export function fileTypeLabel(path: string): string {
  if (fileKind(path) === 'video') return 'Video';
  return GROUP_LABELS[fileTypeGroup(path)];
}

// A finer split again, for tiles that show a per-file glyph and a cheap preview. fileTypeGroup's 'code' means "everything
// else": a `.dat` sensor log is not code, and a tile that calls it code would lie.
export type FileKind =
  | 'image' | 'sheet' | 'document' | 'code' | 'text' | 'markdown'
  | 'pdf' | 'audio' | 'video' | 'archive' | 'unknown';

const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac']);
const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi']);
const ARCHIVE_EXTENSIONS: ReadonlySet<string> = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar']);
const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown']);
const PLAIN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['txt', 'text', 'log']);
// Extensions that surely hold source or config text; anything else in the 'code' group is 'unknown' to a tile.
const KNOWN_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'kt', 'kts', 'java', 'rs', 'go', 'rb', 'sh',
  'bash', 'zsh', 'fish', 'ps1', 'bat', 'json', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'css', 'scss', 'less', 'sql', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'xml', 'lua', 'php',
  'gradle', 'properties',
]);

/** Lowercase extension without the dot; '' for none or a leading-dot dotfile. */
export function fileExtension(path: string): string {
  const lastSlash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const filename = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const lastDot = filename.lastIndexOf('.');
  return lastDot > 0 ? filename.slice(lastDot + 1).toLowerCase() : '';
}

export function fileKind(path: string): FileKind {
  const ext = fileExtension(path);
  if (ext === 'pdf') return 'pdf';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (ARCHIVE_EXTENSIONS.has(ext)) return 'archive';
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown';
  if (PLAIN_TEXT_EXTENSIONS.has(ext)) return 'text';
  const group = fileTypeGroup(path);
  if (group === 'code') return KNOWN_CODE_EXTENSIONS.has(ext) ? 'code' : 'unknown';
  return group;
}

// What a tile can show without opening a viewer. 'markdown' is always RENDERED, never raw `##`.
export type PreviewKind = 'image' | 'markdown' | 'text' | 'glyph';

const IMAGE_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

export function previewKind(path: string): PreviewKind {
  const kind = fileKind(path);
  const ext = fileExtension(path);
  // svg/ico/avif stay on the glyph: an <img> from an arbitrary path may not decode them, and a broken picture is worse than an icon.
  if (kind === 'image') return IMAGE_PREVIEW_EXTENSIONS.has(ext) ? 'image' : 'glyph';
  if (kind === 'markdown') return 'markdown';
  if (kind === 'text' || kind === 'code') return 'text';
  // csv/tsv are tabular TEXT — the first rows are a real preview; xls(x) is not.
  if (kind === 'sheet' && (ext === 'csv' || ext === 'tsv')) return 'text';
  return 'glyph';
}
