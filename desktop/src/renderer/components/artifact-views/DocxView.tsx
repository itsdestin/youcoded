import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ArtifactViewProps } from './types';
import { BinaryContent, CenterLoading } from './BinaryContent';
import { UnreadableFile } from './UnreadableFile';
import { sanitizeDocHtml, splitDocHtml } from './sanitize-doc-html';
import { requestFindRewalk } from './artifact-find-bridge';
// A Word document shares the markdown comment layout (CommentableDocument).
import { CommentableDocument } from '../comments/CommentableDocument';

import { convertDocx, DocxConvertTimeoutError } from './docx-convert-jobs';
import { isRemoteMode } from '../../platform';
import { useOfficeAvailable } from '../office/office-availability';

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

/** `first` is cleaned; `rest` is still raw and is cleaned as it is drawn. */
interface Converted { first: string; rest: string[] }

/** A long document goes in a run per frame: cleaning and drawing it in one step froze the window. It ends as the
 *  same single div with the same children as a short one, and every run goes through the same cleaner. */
function DrawnDocument({ doc, onDone }: { doc: Converted; onDone: (doc: Converted) => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const shownWhole = useRef(false);
  useLayoutEffect(() => {
    const host = hostRef.current!;
    // A changed file is built aside and swapped in whole: drawing it over the old one a run at a time would
    // throw the reader back to the top.
    const aside = shownWhole.current && doc.rest.length > 0;
    const target = aside ? document.createElement('div') : host;
    target.innerHTML = doc.first;
    let next = 0;
    let frame = 0;
    const step = () => {
      if (next < doc.rest.length) {
        frame = requestAnimationFrame(() => {
          target.insertAdjacentHTML('beforeend', sanitizeDocHtml(doc.rest[next++]));
          step();
        });
        return;
      }
      if (aside) {
        host.textContent = '';
        while (target.firstChild) host.appendChild(target.firstChild);
      }
      shownWhole.current = true;
      onDone(doc);
    };
    step();
    return () => cancelAnimationFrame(frame);
  }, [doc, onDone]);
  return <div ref={hostRef} />;
}

type CommentProps = Pick<ArtifactViewProps, 'path' | 'commentsMode' | 'onOpenComments' | 'focusThreadId' | 'projectRoot'>;

function DocxContent({ bytes, absolutePath, path, commentsMode, onOpenComments, focusThreadId, projectRoot }: { bytes: Uint8Array; absolutePath: string } & CommentProps) {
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
        setParseError(null);
        setTimedOut(false);
      })
      .catch((e: any) => {
        if (cancelled) return;
        setParseError(String(e?.message ?? e));
        setTimedOut(e instanceof DocxConvertTimeoutError);
      });
    return () => { cancelled = true; job.cancel(); };
  }, [bytes]);

  const office = useOfficeAvailable();

  // Only the 60-second limit has a known cause, so only it gets the extra sentence.
  if (parseError) {
    return timedOut
      ? <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this document. This document took too long to open." />
      : <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this document" unknownCause={parseError} />;
  }
  if (doc === null) return <CenterLoading what="document" />;

  return (
    // .doc-html (globals.css) styles the converted elements with theme tokens.
    <div className="h-full flex flex-col">
    {/* Said in words: without it, lost colours and centring read as a damaged file. */}
    <div className="shrink-0 px-3 py-1.5 text-2xs text-fg-muted border-b border-edge-dim">
      Plain preview: layout {isRemoteMode() ? 'is' : 'and colours are'} not shown.{office ? ' Press Edit to see the real page.' : ''}
    </div>
    <div className="flex-1 min-h-0">
    <CommentableDocument
      path={path}
      commentsMode={commentsMode}
      onOpenComments={onOpenComments}
      focusThreadId={focusThreadId}
      projectRoot={projectRoot}
      source="rendered"
      contentClassName="doc-html max-w-none"
      // Comment highlights wait for the whole document, or a comment further down reads as lost.
      loading={doc.rest.length > 0 && drawn !== doc}
    >
      <DrawnDocument doc={doc} onDone={onDrawn} />
    </CommentableDocument>
    </div>
    </div>
  );
}
