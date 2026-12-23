// On Wayland the desktop may silently ignore a drag the page has begun (the button came up first, or
// the computer is overloaded). No drag event follows, not even dragend, and Chromium then drops all
// mouse and keyboard input to the window for good. A real drag reports its first dragenter at once,
// so silence means it never began.

const SILENCE_MS = 1500;

let neverStarted = false;

/** For a dragend handler: the drag just ended was one of these, not a drop on the desktop. */
export function dragNeverStarted(): boolean {
  return neverStarted;
}

export function watchForStuckDrags(release: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => clearTimeout(timer);
  const start = (e: DragEvent) => {
    clearTimeout(timer);
    neverStarted = false;
    if (e.defaultPrevented) return;
    timer = setTimeout(() => { neverStarted = true; release(); }, SILENCE_MS);
  };
  const signs = ['dragenter', 'dragover', 'dragleave', 'drop', 'dragend'] as const;
  window.addEventListener('dragstart', start);
  for (const s of signs) window.addEventListener(s, alive, { capture: true, passive: true });
  return () => {
    clearTimeout(timer);
    window.removeEventListener('dragstart', start);
    for (const s of signs) window.removeEventListener(s, alive, true);
  };
}
