import { isRemoteMode } from '../../platform';
import { carryDocxColors, paintDocxColors } from './docx-colors';
import DocxConvertWorker from './docx-convert.worker?worker';
import type { DocxConvertReply } from './docx-convert.worker';

export interface DocxConvertJob { promise: Promise<string>; cancel: () => void }
type Spawn = () => Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;

/** A crafted Word file can keep the converter busy forever. Real documents convert in under a
 *  second, so this only cuts off a file that would never finish. */
export const DOCX_CONVERT_TIME_LIMIT_MS = 60_000;

/** Thrown when the time limit passes, so the viewer can say exactly that rather than a generic failure. */
export class DocxConvertTimeoutError extends Error {
  constructor() { super('document conversion took longer than the time limit'); this.name = 'DocxConvertTimeoutError'; }
}

/** A .docx may carry its own "style map", whose reader can take exponential time on a crafted
 *  file. Real Word documents never have one. */
const MAMMOTH_OPTIONS = { includeEmbeddedStyleMap: false } as const;

/** Convert on the page: only when no worker can be started.
 *  Mammoth is imported here so the viewer does not load ~500 KB beside the worker's own copy. */
async function convertOnPage(bytes: Uint8Array, colors: boolean): Promise<string> {
  // @ts-ignore mammoth.browser lacks type declarations
  const { default: mammoth } = await import('mammoth/mammoth.browser');
  // mammoth wants an ArrayBuffer; pass the bytes' underlying buffer.
  if (!colors) return (await mammoth.convertToHtml({ arrayBuffer: bytes.buffer }, MAMMOTH_OPTIONS)).value;
  const carried = await carryDocxColors(bytes.buffer as ArrayBuffer);
  const result = await mammoth.convertToHtml({ arrayBuffer: carried.bytes }, { ...MAMMOTH_OPTIONS, styleMap: carried.styleMap });
  return paintDocxColors(result.value);
}

/** Word → HTML off the page. Falls back to the page ONLY when a Worker cannot be created;
 *  a crash, a conversion error or the time limit are errors. */
export function convertDocx(bytes: Uint8Array, spawn: Spawn | null = defaultSpawn(), timeLimitMs = DOCX_CONVERT_TIME_LIMIT_MS): DocxConvertJob {
  // A paired phone reads in this view before it edits; a computer's preview says it shows no colours.
  const colors = isRemoteMode();
  let cancelled = false;
  let worker: ReturnType<Spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<string>((resolve, reject) => {
    const finish = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const ok = (html: string) => { finish(); resolve(html); };
    const fail = (e: unknown) => { finish(); reject(e); };
    // On expiry stop the worker (it may be spinning on a hostile file).
    timer = setTimeout(() => { timer = undefined; worker?.terminate(); reject(new DocxConvertTimeoutError()); }, timeLimitMs);
    const fallback = () => { if (!cancelled) convertOnPage(bytes, colors).then(ok, fail); };
    if (!spawn) { fallback(); return; }
    try {
      worker = spawn();
    } catch { fallback(); return; } // no worker on this platform: the old on-page conversion
    try {
      worker.onmessage = (event: MessageEvent<DocxConvertReply>) => {
        worker?.terminate();
        const reply = event.data;
        if (reply?.ok) ok(reply.html);
        else fail(new Error(reply && 'error' in reply ? reply.error : 'conversion failed'));
      };
      // No on-page retry: the file may be what crashed the worker, and it could freeze the window.
      worker.onerror = (event) => { event.preventDefault?.(); worker?.terminate(); fail(new Error('the document converter stopped unexpectedly')); };
      // Copy: a transfer would detach the caller's bytes.
      const copy = bytes.slice().buffer;
      worker.postMessage({ bytes: copy, colors }, [copy] as any);
    } catch {
      // The file never reached the worker, so converting on the page is safe.
      worker.terminate(); worker = undefined; fallback();
    }
  });
  return { promise, cancel: () => { cancelled = true; if (timer !== undefined) clearTimeout(timer); timer = undefined; worker?.terminate(); } };
}

function defaultSpawn(): Spawn | null {
  return typeof Worker === 'undefined' ? null : () => new DocxConvertWorker();
}
