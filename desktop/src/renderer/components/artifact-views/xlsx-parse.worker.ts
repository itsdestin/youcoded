import { Workbook } from 'exceljs';
import { extractSheets, type PlainSheetData } from './xlsx-extract';

export type XlsxParseReply = { ok: true; sheets: PlainSheetData[] } | { ok: false; error: string };

// A worker because parsing a big sheet freezes the window; only drawable cells come back.
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ bytes: ArrayBuffer }>) => void;
  postMessage: (reply: XlsxParseReply) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    const wb = new Workbook();
    await wb.xlsx.load(data.bytes as any);
    scope.postMessage({ ok: true, sheets: extractSheets(wb) });
  } catch (e: any) {
    scope.postMessage({ ok: false, error: String(e?.message ?? e) });
  }
};
