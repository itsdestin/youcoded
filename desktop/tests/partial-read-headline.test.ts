// A read that handed the assistant only part of a file says so on the closed card.
import { describe, it, expect } from 'vitest';
import { buildToolGroupHeadline, isPartialRead } from '../src/renderer/utils/tool-group-summary';
import { capResultToRoom } from '../src/main/harness/tool-result-room';
import { composeNotice } from '../src/main/harness/tools/truncate';
import type { ToolCallState } from '../src/shared/types';

const read = (file: string, response: string, extra: Record<string, unknown> = {}) =>
  ({ toolName: 'Read', toolUseId: `${file}${JSON.stringify(extra)}`, status: 'complete', input: { file_path: file, ...extra }, response }) as unknown as ToolCallState;

const long = 'word '.repeat(2000);
const cut = capResultToRoom(long, 10, { headOnly: true });
const paged = `--- page 1 ---\ntext${composeNotice({ shown: 10, total: 12, unit: 'pages', moreHint: 'pass pages="11-12" for the next range' }, null)}`;

describe('partly read files', () => {
  it('reads the engine’s own notices', () => {
    expect(isPartialRead(read('a.pdf', cut))).toBe(true);
    expect(isPartialRead(read('a.pdf', paged))).toBe(true);
    expect(isPartialRead(read('a.pdf', paged, { pages: '1-10' }))).toBe(false);
    expect(isPartialRead(read('a.md', 'all of it'))).toBe(false);
  });
  it('names them in the group headline', () => {
    expect(buildToolGroupHeadline([read('a.pdf', cut), read('b.pdf', cut)])).toBe('Read part of 2 files');
    expect(buildToolGroupHeadline([read('a.pdf', 'whole'), read('b.pdf', cut)])).toBe('Read 2 files, 1 only in part');
    expect(buildToolGroupHeadline([read('a.pdf', 'whole'), read('b.pdf', 'whole')])).toBe('Read 2 files');
  });
  it('does not flag a long file the assistant went on reading', () => {
    expect(buildToolGroupHeadline([read('a.pdf', paged), read('a.pdf', 'rest', { pages: '11-12' })])).toBe('Read 2 files');
  });
});
