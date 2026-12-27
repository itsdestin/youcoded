// A file attached to a message, read from the copy this device's computer keeps, in the same viewers the files panel uses. For screens with no app of their own to open it
// (a phone, a browser), and for the wait or failure in a saved chat. Read only: the copy is a record of what was sent.
import { Suspense, useSyncExternalStore } from 'react';
import { Button, Dialog, ErrorState } from './ui';
import { BinaryContent, CenterLoading } from './artifact-views/BinaryContent';
import { getViewer, rendersFromBytesOnly } from './artifact-views/RendererRegistry';
import { ViewerErrorBoundary } from './artifact-views/ViewerErrorBoundary';
import { canDownload, canShare, downloadFile, shareFile } from './artifact-views/download-file';
import { attachedFile, showAttachedFile, subscribeAttachedFile } from '../state/attached-file-store';
import { useScreenOpen } from '../shoot-mode';

export function AttachedFileViewer() {
  const file = useSyncExternalStore(subscribeAttachedFile, attachedFile);
  // Photo-only build: a practice picture, as a phone or browser shows one.
  useScreenOpen('chat/attached-file', () => showAttachedFile({ name: 'route-chart.png', path: '/mock/uploads/route-chart.png' }));
  if (!file) return null;
  return (
    <Dialog open onClose={() => showAttachedFile(null)} title={file.name} size="document" scrollBody={false} screen="chat/attached-file">
      {/* WHY a full-height box of its own: the viewers draw to their parent's height, and a scrolling popup body has none. It shrinks to the popup's cap. */}
      <div className="scroll-mask h-dvh min-h-0 shrink overflow-auto">
        {file.error ? <ErrorState message={file.error} onRetry={() => file.retry?.()} /> : !file.path ? <CenterLoading what="file" /> : (
          <ViewerErrorBoundary key={file.path} path={file.path}>
            <Suspense fallback={<CenterLoading what="file" />}><Contents name={file.name} path={file.path} /></Suspense>
          </ViewerErrorBoundary>
        )}
      </div>
      {file.path && (canDownload() || canShare()) && (
        <div className="shrink-0 flex gap-2 px-4 py-3">
          {canDownload() && <Button onClick={() => void downloadFile(file.path!)}>Download</Button>}
          {canShare() && <Button onClick={() => void shareFile(file.path!)}>Share</Button>}
        </div>
      )}
    </Dialog>
  );
}

function Contents({ name, path }: { name: string; path: string }) {
  const props = { path: name, absolutePath: path, isEditable: false };
  if (rendersFromBytesOnly(name)) { const View = getViewer(name); return <View {...props} content={null} />; }
  // text viewers draw a string: read the bytes, and let them say whether this is text at all
  return (
    <BinaryContent absolutePath={path} noun="file">
      {(bytes) => {
        const binary = bytes.subarray(0, 8192).includes(0);
        const View = getViewer(name, { textHint: !binary, binaryHint: binary });
        return <View {...props} content={binary ? null : new TextDecoder().decode(bytes)} />;
      }}
    </BinaryContent>
  );
}
