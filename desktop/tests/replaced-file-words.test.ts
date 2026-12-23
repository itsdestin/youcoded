// A Write that replaced an existing file must not be titled "Created a file": the result says which.
import { describe, it, expect } from 'vitest';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import type { ToolCallState } from '../src/shared/types';

const write = (response: string | undefined, status: ToolCallState['status'] = 'complete'): ToolCallState =>
  ({ toolUseId: 'w', toolName: 'Write', input: { file_path: '/p/soup.txt', content: 'x' }, status, response });

describe('a Write that replaced a file', () => {
  const replaced = write('Overwrote soup.txt (4 chars). This counts as having Read it.');
  it('says so in the step title and the summary line', () => {
    expect(friendlyToolDisplay(replaced).label).toBe('Replaced a file');
    expect(buildToolGroupHeadline([replaced])).toBe('Replaced a file');
  });
  it('a new file is still "Created a file", and counted apart from a replaced one', () => {
    const created = write('Created soup.txt (4 chars).');
    expect(friendlyToolDisplay(created).label).toBe('Created a file');
    expect(buildToolGroupHeadline([created, replaced])).toBe('Created a file and replaced a file');
  });
});
