// When theme particles may move: only while the window is visible and in use (they are costly
// when idle). "Focused" is document.hasFocus(), not the last blur event: clicking an iframe
// blurs the window while hasFocus() stays true. Checked one task later. Focus counts only on
// desktop (`focusMatters`): a WebView or remote tab may report none until tapped.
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
