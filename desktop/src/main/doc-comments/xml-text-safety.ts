// XML 1.0 forbids most C0 control characters even as character references, and linkedom writes them
// anyway. They are stripped, not refused: they arrive invisibly by paste, so nobody could fix a refusal.
const ILLEGAL_XML_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

/** Removes XML-illegal control characters (tab, LF, CR stay). Callers also return the stripped text, so
 *  the screen matches the file. */
export function stripIllegalXmlChars(text: string): string {
  return text.replace(ILLEGAL_XML_CHAR_RE, '');
}

// linkedom also writes and re-reads an undeclared namespace prefix, which Word and Excel call damaged,
// so prefixes are checked here, against the original part so an already broken file does not block a
// write. Only tags are scanned: a comment reading "ratio:1=2" is not an attribute.
const TAG_RE = /<[^!?][^>]*>/g;
const TAG_NAME_PREFIX_RE = /^<\/?([A-Za-z_][\w.-]*):/;
const ATTR_PREFIX_RE = /\s([A-Za-z_][\w.-]*):[\w.-]+\s*=/g;
const DECLARED_PREFIX_RE = /\sxmlns:([A-Za-z_][\w.-]*)\s*=/g;

/** Prefixes used but declared nowhere in the part (a declaration anywhere counts). */
function undeclaredPrefixes(xml: string): Set<string> {
  const declared = new Set<string>(['xml', 'xmlns']);
  const used = new Set<string>();
  for (const [tag] of xml.matchAll(TAG_RE)) {
    for (const m of tag.matchAll(DECLARED_PREFIX_RE)) declared.add(m[1]);
    const name = TAG_NAME_PREFIX_RE.exec(tag);
    if (name) used.add(name[1]);
    for (const m of tag.matchAll(ATTR_PREFIX_RE)) used.add(m[1]);
  }
  return new Set([...used].filter((prefix) => !declared.has(prefix)));
}

/** True when `after` leaves a prefix undeclared that `before` (the same
 *  part's text before this write, or `null` for a brand-new part) did not. */
export function introducesUndeclaredPrefix(before: string | null, after: string): boolean {
  const already = before === null ? new Set<string>() : undeclaredPrefixes(before);
  for (const prefix of undeclaredPrefixes(after)) {
    if (!already.has(prefix)) return true;
  }
  return false;
}
