import { memo, useMemo } from 'react';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';

hljs.registerLanguage('bash', bash);
/** Past this, colouring would hold up the screen. */
const COLOUR_LIMIT = 4000;

/** A shell command, coloured like the chat's code blocks. Every character is kept; hljs escapes the text it wraps. */
export const ShellText = memo(function ShellText({ text }: { text: string }) {
  const html = useMemo(() => (text.length > COLOUR_LIMIT ? null : hljs.highlight(text, { language: 'bash' }).value), [text]);
  return html === null ? <>{text}</> : <code className="hljs shell-text" dangerouslySetInnerHTML={{ __html: html }} />;
});
