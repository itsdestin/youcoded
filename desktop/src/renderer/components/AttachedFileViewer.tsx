// A file attached to a message, read from the copy this device's computer keeps, in the same viewers the files panel uses. Only for screens with no app of their own to open it
// (a phone, a browser). Read only: the copy is a record of what was sent.
import { Suspense, useSyncExternalStore } from 'react';
import { Button, Dialog } from './ui';
import { BinaryContent, CenterLoading } from './artifact-views/BinaryContent';
import { getViewer, rendersFromBytesOnly } from './artifact-views/RendererRegistry';
import { ViewerErrorBoundary } from './artifact-views/ViewerErrorBoundary';
import { downloadFile } from './artifact-views/download-file';
import { attachedFile, showAttachedFile, subscribeAttachedFile, type AttachedFile } from '../state/attached-file-store';
import { isRemoteMode } from '../platform';

export function AttachedFileViewer() {
  const file = useSyncExternalStore(subscribeAttachedFile, attachedFile);
  if (!file) return null;
  return (
    <Dialog open onClose={() => showAttachedFile(null)} title={file.name} size="document" fill noScreen="shows one of the person's own attached files"
      footer={isRemoteMode() ? <Button onClick={() => void downloadFile(file.path)}>Download</Button> : undefined}>
      <ViewerErrorBoundary key={file.path} path={file.path}>
        <Suspense fallback={<CenterLoading what="file" />}><Contents file={file} /></Suspense>
      </ViewerErrorBoundary>
    </Dialog>
  );
}

function Contents({ file }: { file: AttachedFile }) {
  const props = { path: file.name, absolutePath: file.path, isEditable: false };
  if (rendersFromBytesOnly(file.name)) { const View = getViewer(file.name); return <View {...props} content={null} />; }
  // text viewers draw a string: read the bytes, and let them say whether this is text at all
  return (
    <BinaryContent absolutePath={file.path} noun="file">
      {(bytes) => {
        const binary = bytes.subarray(0, 8192).includes(0);
        const View = getViewer(file.name, { textHint: !binary, binaryHint: binary });
        return <View {...props} content={binary ? null : new TextDecoder().decode(bytes)} />;
      }}
    </BinaryContent>
  );
}
