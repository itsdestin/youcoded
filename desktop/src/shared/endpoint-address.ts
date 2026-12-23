// "Is this the same service?", shared by the model catalog (main) and Add provider so they cannot disagree.
// models.dev publishes one service with and without "/v1" and a trailing slash; scheme and port are kept because they
// mean different servers.

/** The comparable form of an address, or null when it is not an http(s) URL. */
export function normalizeEndpoint(url: string): string | null {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  let path = u.pathname.replace(/\/+$/, '');
  if (path.toLowerCase().endsWith('/v1')) path = path.slice(0, -3);
  path = path.replace(/\/+$/, '');
  // URL already lowercases the host and drops a default port.
  return `${u.protocol}//${u.host}${path}`;
}

/** True when both are addresses and name the same service. */
export function sameEndpoint(a: string, b: string): boolean {
  const na = normalizeEndpoint(a);
  return na !== null && na === normalizeEndpoint(b);
}
