import type { NativeTool } from './tools/types';

/** WHY: the pre-write guidance gate must see exactly the same validated,
 * normalized path as execution; invalid args remain ordinary tool errors. */
export function parseToolArgs(tool: NativeTool, input: unknown): ReturnType<NativeTool['inputSchema']['safeParse']> {
  const read = (value: unknown) => tool.inputSchema.safeParse(tool.normalizeInput ? tool.normalizeInput(value) : value);
  let parsed = read(input);
  if (!parsed.success && typeof input === 'string') {
    try {
      const recovered: unknown = JSON.parse(input);
      if (recovered && typeof recovered === 'object') {
        const reparsed = read(recovered);
        if (reparsed.success) parsed = reparsed;
      }
    } catch { /* Let the normal argument-error result explain the invalid input. */ }
  }
  return parsed;
}
