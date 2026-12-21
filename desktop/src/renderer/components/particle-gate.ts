// When the theme's particles may move.
//
// WHY (Destin, 2026-11-30, option A of the idle-cost decision): particles alone kept a third of a processor core
// busy for as long as the app was open — idle with particles off is ~1.4% of a core, with them ~33% (desktop lane,
// 2026-11-29). They now move only while the window is on screen AND is the window the person is using; clicking
// back resumes them on the next frame, where they left off. Known trade-off he accepted: with the app on a second
// screen while he works in another app, the particles hold still.
//
// "Focused" is the document's own hasFocus(), not the last focus/blur event: clicking into an embedded page (an
// iframe in this same window) fires 'blur' on the window but hasFocus() stays true, and the particles must keep
// moving then. The check runs one task after the event, once the browser has finished moving focus.
//
// Focus counts only where the app has desktop windows of its own (`focusMatters`): a phone's WebView or a remote
// browser tab can report no focus until first tapped, and there being on screen already means being in use.
export function watchParticleGate(onChange: (run: boolean) => void, focusMatters: boolean, doc: Document = document, win: Window = window): () => void {
  let last: boolean | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = () => {
    timer = null;
    const run = doc.visibilityState === 'visible' && (!focusMatters || doc.hasFocus());
    if (run !== last) { last = run; onChange(run); }
  };
  const later = () => { if (timer === null) timer = setTimeout(check, 0); };
  doc.addEventListener('visibilitychange', later);
  win.addEventListener('focus', later);
  win.addEventListener('blur', later);
  check();
  return () => {
    doc.removeEventListener('visibilitychange', later);
    win.removeEventListener('focus', later);
    win.removeEventListener('blur', later);
    if (timer !== null) clearTimeout(timer);
  };
}
