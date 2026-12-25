// @ts-ignore mammoth.browser lacks type declarations
import mammoth from 'mammoth/mammoth.browser';
import { carryDocxColors, paintDocxColors } from './docx-colors';

export type DocxConvertReply = { ok: true; html: string } | { ok: false; error: string };

// A worker because the conversion of a long document holds the page ~0.5 s. Cleaning
// (DOMPurify needs the page) stays in DocxView.
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ bytes: ArrayBuffer; colors?: boolean }>) => void;
  postMessage: (reply: DocxConvertReply) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    // Ignore an embedded style map (see MAMMOTH_OPTIONS in docx-convert-jobs.ts; importing it
    // would pull the worker constructor into the worker).
    if (!data.colors) {
      const plain = await mammoth.convertToHtml({ arrayBuffer: data.bytes }, { includeEmbeddedStyleMap: false });
      scope.postMessage({ ok: true, html: plain.value });
      return;
    }
    const { bytes, styleMap } = await carryDocxColors(data.bytes);
    const result = await mammoth.convertToHtml({ arrayBuffer: bytes }, { includeEmbeddedStyleMap: false, styleMap });
    scope.postMessage({ ok: true, html: paintDocxColors(result.value) });
  } catch (e: any) {
    scope.postMessage({ ok: false, error: String(e?.message ?? e) });
  }
};
