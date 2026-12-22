// What "the same website" means for the Ask-first question; the permission rule, the card and the chat memory share it.
// A site is its lower-cased host without a leading "www." and trailing dots. Sub-sites (docs.example.com, x.github.io)
// are DIFFERENT on purpose, since different people run them. The port is not part of the key.
// Returns undefined for a non-web address; the caller then asks about the raw text.
export function siteKeyFor(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  let host: string;
  try { host = new URL(url.trim()).hostname; } catch { return undefined; }
  host = host.replace(/\.+$/, '').toLowerCase();
  if (host.startsWith('www.') && host.length > 4) host = host.slice(4);
  return host || undefined;
}
