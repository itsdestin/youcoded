import XlsxParseWorker from './xlsx-parse.worker?worker';
import type { XlsxParseReply } from './xlsx-parse.worker';
import { extractSheets, PlainSheet } from './xlsx-extract';

export interface XlsxParseJob { promise: Promise<PlainSheet[]>; cancel: () => void }
type Spawn = () => Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;

/** A crafted spreadsheet can keep the reader busy forever; real ones read in seconds. */
export const XLSX_PARSE_TIME_LIMIT_MS = 60_000;

/** Thrown when the time limit passes, so the viewer can say exactly that rather than a generic failure. */
export class XlsxParseTimeoutError extends Error {
  constructor() { super('spreadsheet reading took longer than the time limit'); this.name = 'XlsxParseTimeoutError'; }
}

/** Parse on the page: the fallback when the worker cannot be used.
 *  The reader is imported here so the viewer does not load ExcelJS (~1 MB) beside the worker's own copy. */
async function parseOnPage(bytes: Uint8Array): Promise<PlainSheet[]> {
  const { readWorkbook } = await import('./xlsx-read');
  return extractSheets(await readWorkbook(bytes)).map((d) => new PlainSheet(d));
}

/**
 * Open a workbook off the page. Falls back to parsing on the page when no Worker can be
 * created, or it fails before answering.
 */
export function parseXlsx(bytes: Uint8Array, spawn: Spawn | null = defaultSpawn(), timeLimitMs = XLSX_PARSE_TIME_LIMIT_MS): XlsxParseJob {
  let cancelled = false;
  let worker: ReturnType<Spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<PlainSheet[]>((origResolve, origReject) => {
    const stop = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const resolve = (v: PlainSheet[]) => { stop(); origResolve(v); };
    const reject = (e: unknown) => { stop(); origReject(e); };
    // On expiry stop the worker (it may be spinning on a hostile file).
    timer = setTimeout(() => { timer = undefined; worker?.terminate(); origReject(new XlsxParseTimeoutError()); }, timeLimitMs);
    const fallback = () => { if (!cancelled) parseOnPage(bytes).then(resolve, reject); };
    if (!spawn) { fallback(); return; }
    try {
      worker = spawn();
      worker.onmessage = (event: MessageEvent<XlsxParseReply>) => {
        worker?.terminate();
        const reply = event.data;
        if (reply?.ok) resolve(reply.sheets.map((d) => new PlainSheet(d)));
        else reject(new Error(reply && 'error' in reply ? reply.error : 'parse failed'));
      };
      worker.onerror = (event) => { event.preventDefault?.(); worker?.terminate(); fallback(); };
      // Copy: a transfer would detach the caller's bytes.
      const copy = bytes.slice().buffer;
      worker.postMessage({ bytes: copy }, [copy] as any);
    } catch { fallback(); }
  });
  return { promise, cancel: () => { cancelled = true; if (timer !== undefined) clearTimeout(timer); timer = undefined; worker?.terminate(); } };
}

function defaultSpawn(): Spawn | null {
  return typeof Worker === 'undefined' ? null : () => new XlsxParseWorker();
}
