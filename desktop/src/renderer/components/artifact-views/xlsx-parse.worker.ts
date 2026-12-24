import { extractSheets, type PlainSheetData } from './xlsx-extract';
import { readWorkbook } from './xlsx-read';

export type XlsxParseReply = { ok: true; sheets: PlainSheetData[] } | { ok: false; error: string };

// A worker because parsing a big sheet freezes the window; only drawable cells come back.
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ bytes: ArrayBuffer }>) => void;
  postMessage: (reply: XlsxParseReply) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    scope.postMessage({ ok: true, sheets: extractSheets(await readWorkbook(data.bytes)) });
  } catch (e: any) {
    scope.postMessage({ ok: false, error: String(e?.message ?? e) });
  }
};
