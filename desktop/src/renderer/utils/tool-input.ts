// Tool inputs are unknown JSON from the model: a non-string where text is expected renders "[object Object]" or crashes the
// chat pane. Shared by ToolCard and tool-views/ToolBody.

/** v if it is a string, else ''. */
export function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
