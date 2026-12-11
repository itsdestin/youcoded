// SPIKE S3 (pages-finish #217) — THROWAWAY. Not imported by the app. Models main/wall/ from the sharing design 4.2.
// WHY a plain registry shared by both transports: the design says "one registry, two transports" (the ycwall:
// scheme on desktop, an http listener for phone browsers); this proves one set of headers and one-shot rules serve both.
const crypto = require('node:crypto');

// The wall document's own policy, sent as headers (not inherited from the app). `sandbox` in the header means a
// wall URL opened OUTSIDE the iframe still gets an opaque origin instead of ycwall://<token>.
const PAGE_POLICY = {
  csp: "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'",
  headers: {
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  },
};

function createWallRegistry() {
  const docs = new Map();
  return {
    // 128 random bits as lowercase hex: a standard scheme lowercases hostnames, so the token must survive that.
    open(html, kind = 'page') {
      const token = crypto.randomBytes(16).toString('hex');
      docs.set(token, { html, kind, fetched: false });
      return token;
    },
    close(token) { docs.delete(token); },
    // One-shot: the first request consumes the right to fetch; replay, unknown and closed tokens answer the SAME 404.
    serve(token) {
      const d = docs.get(token);
      const notFound = { status: 404, headers: { ...PAGE_POLICY.headers, 'Content-Type': 'text/plain' }, body: 'not found' };
      if (!d || d.fetched) return notFound;
      d.fetched = true;
      return {
        status: 200,
        headers: { ...PAGE_POLICY.headers, 'Content-Security-Policy': PAGE_POLICY.csp, 'Content-Type': 'text/html; charset=utf-8' },
        body: d.html,
      };
    },
  };
}
module.exports = { createWallRegistry, PAGE_POLICY };
