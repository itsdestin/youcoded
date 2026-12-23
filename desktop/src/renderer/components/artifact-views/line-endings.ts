// Editors hold LF only (a textarea and CodeMirror both hand text back that way), so a Windows-style
// file is compared as LF and written back with its own line endings.

export const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

/** What to write for an edited LF `draft` of `original`: the original itself when nothing changed
 *  (mixed endings survive), else CRLF when most of its line breaks were. */
export function withLineEndings(draft: string, original: string): string {
  if (draft === toLf(original)) return original;
  const crlf = original.split('\r\n').length - 1;
  const all = original.split('\n').length - 1;
  return crlf > all - crlf ? toLf(draft).replace(/\n/g, '\r\n') : draft;
}
