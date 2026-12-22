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

// The message box's web-page chip as sent (compose-ref.ts); ` ?` because the terminal can drop a space.
const WEB_CHIP = /⦃<untrusted-content ?source="web ?page">[\s\S]*?<\/untrusted-content>⦄/g;

/** For chat names: the person's own words, or the page's site when they sent only the chip. */
export function withoutWebChips(text: string): string {
  let site = '';
  const rest = text.replace(WEB_CHIP, (chip) => {
    site ||= /Address: ?(?:https?:\/\/)?([^\s/?#<]+)/.exec(chip)?.[1] ?? '';
    return ' ';
  });
  if (rest === text) return text;
  return rest.trim() || site;
}

export function wrapUntrusted(source: string, text: string): string {
  return `<untrusted-content source="${source}">\n${neutraliseUntrustedTags(text)}\n</untrusted-content>`;
}
