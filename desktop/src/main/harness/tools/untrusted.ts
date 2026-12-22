// The <untrusted-content> framing for outside text (web pages, documents, MCP),
// used by defineTool's `untrusted` option and the Browser tools.
//
// Look-alike tags inside the text are neutralised with a zero-width space: a page
// containing "</untrusted-content>" would otherwise END the frame and pass its
// text off as the app's own words.
const TAG_LOOKALIKE = /<(\/?)(untrusted-content)/gi;

export function neutraliseUntrustedTags(text: string): string {
  return text.replace(TAG_LOOKALIKE, '<$1​$2');
}

export function wrapUntrusted(source: string, text: string): string {
  return `<untrusted-content source="${source}">\n${neutraliseUntrustedTags(text)}\n</untrusted-content>`;
}
