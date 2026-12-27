import { Button } from '../ui';
import { formatFileSize, REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../../../shared/remote-file-limits';
import { canDownload, canShare, downloadFile, shareFile } from './download-file';

// The card a phone shows for a file over its preview ceiling (remote-file-limits.ts): name,
// size, Download. Shared by ActiveArtifactView and BinaryContent so they cannot differ.

/** "PDF", "Image", "Text", "File" — the kind a phone user would call it. */
function describeKind(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return 'PDF';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'].includes(ext)) return 'Image';
  if (['docx', 'doc'].includes(ext)) return 'Document';
  if (['xlsx', 'xls', 'csv'].includes(ext)) return 'Spreadsheet';
  if (['md', 'txt', 'log', 'json', 'yaml', 'yml', 'html', 'ts', 'tsx', 'js', 'py', 'kt'].includes(ext)) return 'Text';
  return 'File';
}

export function RemoteFileCard({ path, sizeBytes, reason, projectRoot, artifactId }: {
  /** Absolute path of the file — what Download asks the host for. */
  path: string;
  sizeBytes?: number;
  /** Why there is no preview. `too-large` is the only reason today. */
  reason: 'too-large';
  /** The project folder and tracked record id, when the viewer knows them. */
  projectRoot?: string;
  artifactId?: string;
}) {
  const name = path.split(/[\\/]/).pop() ?? path;
  const kind = describeKind(path);
  const limit = kind === 'Text'
    ? formatFileSize(REMOTE_TEXT_PREVIEW_MAX_BYTES)
    : formatFileSize(REMOTE_BINARY_PREVIEW_MAX_BYTES);
  // With the project and record, the host can authorize a tracked file through its record.
  const download = () => { void downloadFile(path, projectRoot && artifactId ? { projectRoot, artifactId } : undefined); };
  return (
    <div className="h-full flex items-center justify-center p-6">
      <div className="w-full max-w-xs rounded-lg bg-inset px-4 py-5 flex flex-col items-center text-center gap-1.5">
        <div className="text-sm font-medium text-fg break-all">{name}</div>
        <div className="text-xs text-fg-2">
          {typeof sizeBytes === 'number' ? `${formatFileSize(sizeBytes)} · ${kind}` : kind}
        </div>
        {reason === 'too-large' && (
          <p className="text-xs text-fg-muted mt-1">
            Too big to preview on a phone (limit {limit}). {canShare() ? 'Share it to open it in another app.' : 'Download it instead.'}
          </p>
        )}
        <div className="mt-3 flex gap-2">
          {/* This card is for a screen that cannot preview, so Download stays unless sharing replaces it. */}
          {(canDownload() || !canShare()) && <Button variant="primary" size="sm" onClick={download}>Download</Button>}
          {canShare() && <Button variant="primary" size="sm" onClick={() => { void shareFile(path); }}>Share</Button>}
        </div>
      </div>
    </div>
  );
}
