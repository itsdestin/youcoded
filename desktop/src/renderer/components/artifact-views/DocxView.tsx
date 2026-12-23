import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ArtifactViewProps } from './types';
import { BinaryContent, CenterLoading, CenterNote } from './BinaryContent';
import { sanitizeDocHtml, splitDocHtml } from './sanitize-doc-html';
import { requestFindRewalk } from './artifact-find-bridge';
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

/** `first` is cleaned; `rest` is still raw and is cleaned as it is drawn. */
interface Converted { first: string; rest: string[] }

/** A long document goes in a run per frame: cleaning and drawing it in one step froze the window. It ends as the
 *  same single div with the same children as a short one, and every run goes through the same cleaner. */
function SlicedDocument({ doc, onDone }: { doc: Converted; onDone: (doc: Converted) => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current!;
    host.innerHTML = doc.first;
    let next = 0;
    let frame = requestAnimationFrame(function draw() {
      host.insertAdjacentHTML('beforeend', sanitizeDocHtml(doc.rest[next++]));
      if (next < doc.rest.length) frame = requestAnimationFrame(draw);
      else onDone(doc);
    });
    return () => cancelAnimationFrame(frame);
  }, [doc, onDone]);
  return <div ref={hostRef} />;
}

type CommentProps = Pick<ArtifactViewProps, 'path' | 'commentsMode' | 'onOpenComments' | 'focusThreadId' | 'projectRoot'>;

function DocxContent({ bytes, path, commentsMode, onOpenComments, focusThreadId, projectRoot }: { bytes: Uint8Array } & CommentProps) {
  const [doc, setDoc] = useState<Converted | null>(null);
  const [drawn, setDrawn] = useState<Converted | null>(null);
  const onDrawn = useCallback((done: Converted) => {
    setDrawn(done);
    // A search already typed counts again, against the whole document.
    requestFindRewalk();
  }, []);
  const [parseError, setParseError] = useState<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Converted off the page (docx-convert-jobs.ts) so a big document never freezes the window.
    const job = convertDocx(bytes);
    job.promise
      // Cleaned before it is ever stored for render — see sanitize-doc-html.ts.
      .then((value) => {
        if (cancelled) return;
        const [first, ...rest] = splitDocHtml(value);
        setDoc({ first: sanitizeDocHtml(first), rest });
      })
      .catch((e: any) => {
        if (cancelled) return;
        setParseError(String(e?.message ?? e));
        setTimedOut(e instanceof DocxConvertTimeoutError);
      });
    return () => { cancelled = true; job.cancel(); };
  }, [bytes]);

  // Only the 60-second limit has a known cause, so only it gets the extra sentence.
  if (parseError) return <CenterNote>Couldn’t open this document.{timedOut ? ' This document took too long to open.' : ''}</CenterNote>;
  if (doc === null) return <CenterLoading what="document" />;
  const sliced = doc.rest.length > 0;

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
      // Comment highlights wait for the whole document, or a comment further down reads as lost.
      loading={sliced && drawn !== doc}
    >
      {sliced ? <SlicedDocument doc={doc} onDone={onDrawn} /> : <div dangerouslySetInnerHTML={{ __html: doc.first }} />}
    </CommentableDocument>
  );
}
