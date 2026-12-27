import { useContext } from 'react';
import type { ArtifactViewProps } from './types';
import { getCapabilities } from '../../platform';
import { Button } from '../ui';
import { openFile } from '../../utils/open-file';
import { READ_BINARY_MAX_BYTES } from '../../../shared/artifacts/editable-path-policy';
import { ChatOriginContext } from '../../utils/chat-shell';
import { formatBytes } from '../../../shared/format-bytes';

export function BinaryFallback({ path, absolutePath, contentInfo, sniffedBinaryTextFile }: ArtifactViewProps) {
  const chat = useContext(ChatOriginContext);
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const size = contentInfo?.sizeBytes;
  // State the true reason: size only when the file is genuinely past what we can load.
  const message = size !== undefined && size > READ_BINARY_MAX_BYTES
    ? `This file is ${formatBytes(size)} — larger than YouCoded can display.`
    : sniffedBinaryTextFile
      // The format is supported; this file just isn't text.
      ? `This ${ext ? `.${ext} ` : ''}file contains data that isn’t text, so it can’t be shown here.`
      : path.includes('.') && ext
        // "yet": admits a gap rather than refusing the file.
        ? `YouCoded can’t display .${ext} files yet.`
        : 'YouCoded can’t display this kind of file yet.';
  // shell.openPath only works on desktop.
  const canOpenInOs = getCapabilities().openInOs;
  const openExternally = () => openFile(absolutePath, 'open the file', chat);
  return (
    <div className="flex flex-col items-center justify-center h-full p-8 text-fg-muted">
      <p className="mb-4">{message}</p>
      <p className="mb-4 font-mono text-sm">{path}</p>
      {canOpenInOs && (
        <Button
          // Same label as the drawer toolbar, CsvView and XlsxView.
          size="lg"
          onClick={openExternally}
          title="Open with the default app"
        >
          Open externally
        </Button>
      )}
    </div>
  );
}
