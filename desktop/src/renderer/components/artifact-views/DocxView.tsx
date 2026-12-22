import { useEffect, useState } from 'react';
import type { ArtifactViewProps } from './types';
import { BinaryContent, CenterLoading } from './BinaryContent';
import { UnreadableFile } from './UnreadableFile';
import { sanitizeDocHtml } from './sanitize-doc-html';
// A Word document shares the markdown comment layout (CommentableDocument).
import { CommentableDocument } from '../comments/CommentableDocument';

import { convertDocx, DocxConvertTimeoutError } from './docx-convert-jobs';

export function DocxView({ absolutePath, path, commentsMode, onOpenComments, focusThreadId, projectRoot }: ArtifactViewProps) {
  // BinaryContent owns the byte read and remounts per file.
  return (
    <BinaryContent absolutePath={absolutePath} noun="document">
      {(bytes) => (
        <DocxContent
          bytes={bytes}
          absolutePath={absolutePath}
          path={path}
          commentsMode={commentsMode}
          onOpenComments={onOpenComments}
          focusThreadId={focusThreadId}
          projectRoot={projectRoot}
        />
      )}
    </BinaryContent>
  );
}

type CommentProps = Pick<ArtifactViewProps, 'path' | 'commentsMode' | 'onOpenComments' | 'focusThreadId' | 'projectRoot'>;

function DocxContent({ bytes, absolutePath, path, commentsMode, onOpenComments, focusThreadId, projectRoot }: { bytes: Uint8Array; absolutePath: string } & CommentProps) {
  const [html, setHtml] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Converted off the page (docx-convert-jobs.ts) so a big document never freezes the window.
    const job = convertDocx(bytes);
    job.promise
      // Cleaned before it is ever stored for render — see sanitize-doc-html.ts.
      .then((value) => { if (!cancelled) { setHtml(sanitizeDocHtml(value)); setParseError(null); setTimedOut(false); } })
      .catch((e: any) => {
        if (cancelled) return;
        setParseError(String(e?.message ?? e));
        setTimedOut(e instanceof DocxConvertTimeoutError);
      });
    return () => { cancelled = true; job.cancel(); };
  }, [bytes]);

  // Only the 60-second limit has a known cause, so only it gets the extra sentence.
  if (parseError) {
    return timedOut
      ? <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this document. This document took too long to open." />
      : <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this document" unknownCause={parseError} />;
  }
  if (html === null) return <CenterLoading what="document" />;

  return (
    // .doc-html (globals.css) styles the converted elements with theme tokens.
    <CommentableDocument
      path={path}
      commentsMode={commentsMode}
      onOpenComments={onOpenComments}
      focusThreadId={focusThreadId}
      projectRoot={projectRoot}
      source="rendered"
      contentClassName="doc-html max-w-none"
    >
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </CommentableDocument>
  );
}
