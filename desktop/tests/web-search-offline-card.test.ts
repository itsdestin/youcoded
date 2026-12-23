import { describe, it, expect } from 'vitest';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import type { ToolCallState } from '../src/shared/types';

describe('a web search that failed', () => {
  it('is not titled as one that happened', () => {
    const tool = { toolUseId: 't', toolName: 'WebSearch', input: { query: 'q' }, status: 'failed', error: "Couldn't search the web. You're offline." } as unknown as ToolCallState;
    expect(friendlyToolDisplay(tool).label).toBe("Couldn't search the web");
  });
});
