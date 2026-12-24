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

// This computer, the home network and Tailscale's range: servers there rarely speak https.
// Number ranges count only as a whole IP address: 10.example.com is a public name, and http would send its key unencrypted.
// An IPv6 address counts only when it is this computer (::1, ::) or private (fc/fd, fe80).
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|0\.0\.0\.0|\[::1?\]|\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):.*\]|[^.:]+|(127\.\d+|10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d+\.\d+)$/i;

/** A typed address with the scheme people leave off, or null when it is not a web address. */
export function completeAddress(typed: string): string | null {
  const t = typed.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return normalizeEndpoint(t) ? t : null;
  // "http:/x" and "http//x" are typos, not a host called "http".
  if (/^https?[:/]/i.test(t)) return null;
  let u: URL;
  try { u = new URL(`https://${t}`); } catch { return null; }
  // A tailnet name typed with a model server's port is almost always that server, plain. 443, 8443 and 10000
  // are Tailscale's usual https ports; `tailscale serve` can use others, and typing https:// still wins.
  const tailnetPort = u.hostname.endsWith('.ts.net') && u.port !== '' && u.port !== '8443' && u.port !== '10000';
  return `${PRIVATE_HOST.test(u.hostname) || tailnetPort ? 'http' : 'https'}://${t}`;
}
