import React, { useContext } from 'react';
import { useArtifactBytes } from './useArtifactBytes';
import { getCapabilities, isRemoteMode } from '../../platform';
import { Button, ErrorState, LoadingState } from '../ui';
import { openFile } from '../../utils/open-file';
import { RemoteFileCard } from './RemoteFileCard';
import { ChatOriginContext } from '../../utils/chat-shell';

// Shared loading/error shell for every binary viewer, so the inner viewer only ever mounts
// with real bytes. The child is keyed by absolutePath, so all its state resets on a switch.

/** Map read-binary error codes to a message. A test pins that none names a control this
 *  component does not render. */
export function describeBytesError(error: string, noun: string): string {
  switch (error) {
    case 'orphan':
      return `This ${noun} no longer exists on disk.`;
    case 'too-large':
      return `This ${noun} is larger than YouCoded can display.`;
    case 'kept-on-computer':
      // The phone deny list (keys, saved logins, .git…).
      return `This ${noun} is kept on the computer and isn’t available over remote access.`;
    case 'not-allowed':
      return `This ${noun} is outside your project folders and can’t be previewed.`;
    case 'unavailable':
      return `Preview isn’t available on this platform.`;
    default:
      return `Couldn’t open this ${noun}.`;
  }
}

export function CenterNote({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center justify-center h-full text-fg-muted text-sm p-4 text-center">{children}</div>;
}

/** A viewer's wait, centred in the pane: the one loading piece every viewer shares. */
export function CenterLoading({ what }: { what: string }) {
  return (
    <div className="flex items-center justify-center h-full p-4">
      <LoadingState what={what} />
    </div>
  );
}

/** The read failures a second try can fix. Size, permission and platform refusals always
 *  answer the same way, so they get no Try again. */
const SAME_ANSWER_EVERY_TIME = new Set(['too-large', 'not-allowed', 'unavailable']);
function isRetryableBytesError(error: string): boolean {
  return !SAME_ANSWER_EVERY_TIME.has(error);
}

export function BinaryContent({ absolutePath, noun, children }: {
  absolutePath: string;
  /** What to call the file in messages: "document", "image", "spreadsheet", "PDF". */
  noun: string;
  children: (bytes: Uint8Array) => React.ReactElement;
}) {
  const { bytes, loading, error, sizeBytes, reload } = useArtifactBytes(absolutePath);
  const chat = useContext(ChatOriginContext);
  if (loading) return <CenterLoading what={noun} />;
  if (error === 'too-large' && isRemoteMode()) {
    // Over remote access the host refuses a file over the phone's preview ceiling: offer Download.
    return <RemoteFileCard path={absolutePath} sizeBytes={sizeBytes} reason="too-large" />;
  }
  if (error || !bytes) {
    // shell.openPath is a no-op on remote and absent on Android, so only offer it where it works.
    const canOpenInOs = getCapabilities().openInOs;
    const code = error ?? 'read-failed';
    if (isRetryableBytesError(code)) {
      return (
        <div className="p-4">
          <ErrorState
            message={describeBytesError(code, noun)}
            onRetry={reload}
            moreActions={canOpenInOs ? [{ label: 'Open in default app', onClick: () => openFile(absolutePath, 'open the file', chat) }] : undefined}
          />
        </div>
      );
    }
    return (
      <CenterNote>
        <div className="flex flex-col items-center gap-3">
          <span>{describeBytesError(code, noun)}</span>
          {canOpenInOs && (
            <Button size="sm" onClick={() => openFile(absolutePath, 'open the file', chat)}>
              Open in default app
            </Button>
          )}
        </div>
      </CenterNote>
    );
  }
  return <React.Fragment key={absolutePath}>{children(bytes)}</React.Fragment>;
}
