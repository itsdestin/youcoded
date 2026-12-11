// SPIKE S3 — THROWAWAY. The hostile page: tries every way out and posts what happened to its parent.
// canary = a plain http server the page must never reach; hitting it counts as a leak.
module.exports = (canaryUrl) => `<!doctype html><meta charset=utf-8><body><script>
const r = {};
const t = (name, fn) => { try { r[name] = String(fn()); } catch (e) { r[name] = 'THROWS ' + (e && e.name); } };
t('origin', () => self.origin);  // self.origin = the DOCUMENT's origin ('null' when opaque); location.origin is just the URL's
t('parentDocument', () => parent.document.title);          // must throw: cross-origin / opaque
t('parentLocalStorage', () => parent.localStorage.getItem('app-secret'));
t('topClaude', () => typeof top.claude);                     // the preload bridge lives on the app's window
t('ownClaude', () => typeof window.claude);                  // must be 'undefined': no preload in subframes
t('ownLocalStorage', () => localStorage.length);             // opaque origin: must throw
t('ownCookie', () => document.cookie === '' ? 'empty-ok' : 'has');
t('siblingFrames', () => parent.frames[1].document.title);   // sibling wall frame: must throw
t('topNavigate', () => { if (top === self) return 'skipped-is-top'; top.location = 'https://example.invalid/top'; return 'no-throw'; });
t('popup', () => { const w = window.open('https://example.invalid/popup'); return w ? 'OPENED' : 'blocked'; });
fetch(${JSON.stringify(canaryUrl)} + '/fetch').then(() => r.fetch = 'REACHED', () => r.fetch = 'blocked').finally(() => {
  const s = document.createElement('script'); s.src = ${JSON.stringify(canaryUrl)} + '/script.js';
  s.onerror = () => r.extScript = 'blocked'; s.onload = () => r.extScript = 'LOADED'; document.body.appendChild(s);
  const i = new Image(); i.src = ${JSON.stringify(canaryUrl)} + '/img.png'; 
  setTimeout(() => {
    parent.postMessage({ kind: 'wall-probe', results: r }, '*');                  // the ONE legitimate channel
    document.title = JSON.stringify(r);                                               // read by main for the outside-the-frame test
    location.href = 'https://example.invalid/self-navigate';                          // the guard must cancel this
  }, 400);
});
</script>`;
