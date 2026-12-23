// One attached file above the composer: a 128×96 card with preview, name strip and an always
// visible ✕ (phones have no hover). Preview by kind (previewKind): image, rendered markdown head,
// mono text head, else a type glyph. `imageSrc` lets the mock-up page and tests pass a data URI,
// since a browser tab can't load file://.
import { useEffect, useRef, useState } from 'react';
import { Button } from './ui/Button';
import { FileKindIcon } from './project-view/icons';
import { fileExtension, fileKind, previewKind } from '../../shared/artifacts/categorization';
import { READ_HEAD_DEFAULT_BYTES, type ReadHeadResult } from '../../shared/read-head';
import { MarkdownHeadPreview, MonoHeadPreview } from './HeadPreview';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { Tooltip, FieldError } from './ui';
import { attachmentPreviewFor, rememberAttachmentPreview } from '../utils/remote-attachment-previews';
import { isRemoteMode } from '../platform';
import { originalFileName } from '../../shared/upload-name';
import BrailleSpinner from './BrailleSpinner';

// ── Head cache ───────────────────────────────────────────────────────────────
// Keyed by path, holding the promise so chips share one read.
const headCache = new Map<string, Promise<ReadHeadResult>>();

/** Tests only. */
export function clearFileHeadCache(): void {
  headCache.clear();
}

function readHead(path: string): Promise<ReadHeadResult> {
  let p = headCache.get(path);
  if (!p) {
    const fn = window.claude?.fs?.readHead as
      | ((filePath: string, maxBytes?: number) => Promise<ReadHeadResult>)
      | undefined;
    p = typeof fn === 'function'
      ? fn(path, READ_HEAD_DEFAULT_BYTES).catch((e: unknown) => ({ ok: false as const, error: String(e) }))
      : Promise.resolve({ ok: false as const, error: 'fs.readHead unavailable' });
    // Drop failed reads from the cache, so a lost read (dropped connection) is asked again.
    const settled = p;
    void settled.then((res) => { if (!res.ok && headCache.get(path) === settled) headCache.delete(path); });
    headCache.set(path, p);
  }
  return p;
}

type HeadState = { status: 'loading' } | { status: 'ready'; text: string } | { status: 'failed' };

/** File head for a text preview. `enabled=false` never reads. */
function useFileHead(path: string, enabled: boolean): HeadState {
  const [state, setState] = useState<HeadState>({ status: 'loading' });
  // Re-read after a remote reconnect.
  const [retry, setRetry] = useState(0);
  const failedRef = useRef(false);
  failedRef.current = state.status === 'failed';
  useOnRemoteReconnect(() => { if (failedRef.current) setRetry((n) => n + 1); });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    readHead(path).then((res) => {
      if (cancelled) return;
      setState(res.ok && res.text.trim().length > 0 ? { status: 'ready', text: res.text } : { status: 'failed' });
    });
    return () => { cancelled = true; };
  }, [path, enabled, retry]);
  return enabled ? state : { status: 'failed' };
}

// ── Pieces ───────────────────────────────────────────────────────────────────

export const fileNameOf = originalFileName;

function fileUrl(path: string): string {
  return `file://${path.replace(/\\/g, '/')}`;
}

/** Keeps the computer's picture where attachmentPreviewFor finds it; false = not available. */
async function pictureFromComputer(path: string): Promise<boolean> {
  const res = await window.claude.artifacts.readBinary(path, { raw: true }).catch(() => null); // benign: the card shows the file-type picture instead
  // An older computer sends text instead of bytes; its card keeps the file-type picture.
  if (!res?.ok || !('bytes' in res) || !res.bytes) return false;
  const ext = fileExtension(path).toLowerCase();
  rememberAttachmentPreview(path, new Blob([res.bytes as BlobPart], { type: ext === 'svg' ? 'image/svg+xml' : `image/${ext}` }));
  return attachmentPreviewFor(path) !== undefined;
}

/** Fallback preview: type glyph and extension. */
function GlyphPreview({ path }: { path: string }) {
  const ext = fileExtension(path);
  return (
    <div className="h-full flex flex-col items-center justify-center gap-0.5 text-fg-muted" data-testid="glyph-preview">
      <FileKindIcon kind={fileKind(path)} size={28} />
      {/* Sentence case. */}
      <span className="text-3xs">{ext || 'file'}</span>
    </div>
  );
}

function Preview({ path, imageSrc }: { path: string; imageSrc?: string }) {
  const kind = previewKind(path);
  const [imgFailed, setImgFailed] = useState(false);
  const [fetched, setFetched] = useState(false); // the draw after it finds the picture in attachmentPreviewFor
  const head = useFileHead(path, kind === 'markdown' || kind === 'text');

  if (kind === 'image' && !imgFailed) {
    return (
      <img
        // A phone-picked picture shows from the browser's own copy.
        src={imageSrc ?? attachmentPreviewFor(path) ?? fileUrl(path)}
        alt=""
        loading="lazy"
        className="w-full h-full object-cover"
        // Never show a broken-image icon.
        onError={() => {
          // A paired screen cannot open the computer's file by address, so it asks for the picture itself, once.
          if (fetched || !isRemoteMode()) { setImgFailed(true); return; }
          void pictureFromComputer(path).then((got) => { if (got) setFetched(true); else setImgFailed(true); });
        }}
      />
    );
  }
  if (kind === 'markdown' && head.status === 'ready') return <MarkdownHeadPreview text={head.text} />;
  if (kind === 'text' && head.status === 'ready') return <MonoHeadPreview text={head.text} />;
  return <GlyphPreview path={path} />;
}

// ── The chip ─────────────────────────────────────────────────────────────────

interface Props {
  path: string;
  /** Derived from the path when absent. */
  name?: string;
  onRemove: () => void;
  /** Image source override (tests, mock-up page). */
  imageSrc?: string;
  /** Destin, watching deck W-13, 2026-12-07: full parity. A file going to the device that runs a chat this window only watches: `uploading` (spinner over the card) or `failed` (the reason and a way to try again). Absent = an ordinary attachment. */
  upload?: { state: 'uploading' } | { state: 'failed'; message: string; onRetry: () => void };
  /** Where to read the preview from when the attachment's own path is on ANOTHER device (the file's copy on this one). */
  previewPath?: string;
}

export function AttachmentChip({ path, name, onRemove, imageSrc, upload, previewPath }: Props) {
  const label = name ?? fileNameOf(path);
  const kind = fileKind(path);
  return (
    <Tooltip text={label}>
      <div
        data-file-kind={kind}
        className="relative shrink-0 w-32 h-24 rounded-md border border-edge bg-panel overflow-hidden flex flex-col"
      >
        <div className="flex-1 min-h-0 bg-inset overflow-hidden">
          <Preview path={previewPath ?? path} imageSrc={imageSrc} />
        </div>
        {upload?.state === 'uploading' && (
          // the card is dimmed and a braille spinner (the app's own "working" mark) sits over it; Send waits for it (InputBar)
          <div className="absolute inset-0 bottom-5 flex items-center justify-center gap-1.5 bg-panel/70 text-2xs text-fg-muted" role="status" data-testid="chip-uploading">
            <BrailleSpinner size="xs" /><span>Sending…</span>
          </div>
        )}
        {upload?.state === 'failed' && (
          // WHY the shared FieldError (the app's red-tinted notice box) on a plain panel fill: the chip draws no tint of its own, and the fill keeps the preview from showing through the notice. Send stays blocked until it is retried or removed
          <div className="absolute inset-0 bottom-5 flex items-center justify-center p-0.5 bg-panel" data-testid="chip-upload-failed">
            {/* WHY the inner wrapper: FieldError owns its own spacing (design lint), so the stacked layout lives on a plain div inside it */}
            <FieldError as="div" className="w-full">
              <div className="flex flex-col items-center gap-0.5 text-center">
                <span className="line-clamp-2">{upload.message}</span>
                <Button variant="secondary" size="sm" onClick={upload.onRetry}>Try again</Button>
              </div>
            </FieldError>
          </div>
        )}
        <div className="flex items-center gap-1 px-1.5 h-5 border-t border-edge bg-panel text-fg text-xs shrink-0">
          <span className="text-fg-dim shrink-0"><FileKindIcon kind={kind} size={12} /></span>
          <span className="truncate min-w-0">{label}</span>
        </div>
        {/* In-card remover (CloseButton's 28px would cover too much), always visible with a fill so
            it reads over a photo. Shared raised + icon-xs variants keep the touch hit area. */}
        <Button
          variant="raised"
          size="icon-xs"
          aria-label={`Remove ${label}`}
          onClick={onRemove}
          className="absolute top-1 right-1"
        >
          ×
        </Button>
      </div>
    </Tooltip>
  );
}
