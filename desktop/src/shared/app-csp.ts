// The Content-Security-Policy of the app's main page (renderer/index.html), built in ONE place. Vite stamps it into
// index.html as a <meta> tag (vite.config.ts), covering the desktop window, the phone's browser and the Android WebView.
//
// WHY script-src is wide open (tried tightening it): every HTML preview and app "page" is an <iframe srcdoc> document that
// INHERITS the parent's policy, and each needs inline scripts, eval (CDN builds) and CDN scripts. script-src can become
// 'self' only once those frames are served from their own address (as the Office editor's `office:` scheme is).
// Every source list below must stay wide enough for those previews.
//
// HONEST LIMIT: this does NOT stop data being sent out (images, websockets, frames and https scripts are still allowed).
// It guards against stray fetch calls and plugins, nothing more.

/** Hosts the page itself calls with fetch(): the marketplace/account Worker. Game lobbies use a wss: socket (allowed below). */
const API_HOSTS = ['https://api.youcoded.ai'];

export function buildAppCsp(opts: { workbench?: boolean } = {}): string {
  // Only the UI workbench (never shipped) frames the Office editor from a local practice server on a changing port.
  const workbenchHosts = opts.workbench ? ' http://127.0.0.1:* http://localhost:*' : '';
  return [
    "default-src 'self'",
    // See the long note above: inline + eval + https because srcdoc frames inherit this list.
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https:",
    "style-src 'self' 'unsafe-inline' https:",
    "img-src 'self' data: blob: file: theme-asset: https: http:",
    "font-src 'self' data: file: theme-asset: https:",
    "media-src 'self' data: blob: file: theme-asset: https:",
    // ws:/wss: because the phone app and a second computer connect to the host by any address.
    `connect-src 'self' file: data: blob: theme-asset: ws: wss: ${API_HOSTS.join(' ')}${workbenchHosts}`,
    // about:srcdoc frames (previews, pages) are always allowed; office: is the document editor; https: for embeds in previews.
    `frame-src 'self' office: blob: https: http:${workbenchHosts}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    // No <form> may post anywhere (inherited by previews, which also set their own).
    "form-action 'none'",
  ].join('; ');
}
