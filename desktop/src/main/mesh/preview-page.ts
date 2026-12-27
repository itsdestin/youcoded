// A page of a chat read from the Mesh's stored copy, for the Resume preview and the phone's previous chats: any chat opens with its device
// off. Read only: it writes no chat file, moves nothing and starts nothing. The same page code as a file (transcript-page.ts), over the
// store's lines, so a 30 MB chat is read a page at a time.
import { pageOf, PAGE_MAX_BYTES, type PageSource, type ScannedLine } from '../transcript-page';
import type { TranscriptPageResult } from '../../shared/types';
import { MESH_CURSOR } from '../../shared/chatsearch-refs';

/** Lines asked of the store at a time, walking back from the page's end. */
const BATCH = 256;

export type ReadLines = (version: string, from: number, to: number) => Promise<Buffer[]>;

/** The stored copy `version` (`count` lines) as a page source. Offsets are line numbers. */
function storedSource(read: ReadLines, version: string, count: number): PageSource {
  const textOf = (line: Buffer): string => line.toString('utf8', 0, line[line.length - 1] === 0x0a ? line.length - 1 : line.length);
  return {
    path: `${MESH_CURSOR}${version}`,
    size: count,
    async window(end) {
      const lines: ScannedLine[] = [];
      let from = end; let bytes = 0;
      while (from > 0 && bytes < PAGE_MAX_BYTES) {
        const start = Math.max(0, from - BATCH);
        const batch = await read(version, start, from);
        let i = batch.length - 1;
        // at least one line, however big, so a page always moves back
        for (; i >= 0 && (lines.length === 0 || bytes + batch[i].length <= PAGE_MAX_BYTES); i--) { bytes += batch[i].length; lines.push({ offset: start + i, text: textOf(batch[i]) }); }
        from = start + i + 1;
        if (i >= 0) break;
      }
      lines.reverse();
      return { lines, scanStart: from };
    },
    async after(end) {
      return end >= count ? '' : (await read(version, end, Math.min(count, end + BATCH))).map(textOf).join('\n');
    },
  };
}

export function readStoredPage(read: ReadLines, o: { version: string; lines: number; sessionId: string; before: number | null; format: 'claude' | 'native'; subagentsDir?: string }): Promise<TranscriptPageResult> {
  return pageOf(storedSource(read, o.version, o.lines), { sessionId: o.sessionId, endOffset: o.before, format: o.format, ...(o.subagentsDir ? { subagentsDir: o.subagentsDir } : {}) });
}
