// Appearance's "Text size": the same zoom as Ctrl and +/-/0, for anyone who does not know the keys.
import { useEffect, useRef, useState } from 'react';
import { getPlatform, isRemoteMode } from '../../platform';
import { ZOOM_CHANGED } from '../../hooks/useZoomControls';
import { Button, SettingRow } from '../ui';

/** The window's zoom percentage, or null where there is no text size to change. */
export function useTextSize(): number | null {
  // Only the computer's own window: from a phone or browser these calls resize the COMPUTER's screen.
  const here = getPlatform() === 'electron' && !isRemoteMode() && !!window.claude?.zoom;
  const [percent, setPercent] = useState(100);
  useEffect(() => {
    if (!here) return;
    let live = true;
    // benign: stays at 100 until the next press
    window.claude.zoom.get().then((p) => { if (live && typeof p === 'number') setPercent(p); }).catch(() => {});
    // The keys work while this is open.
    const onZoom = (e: Event) => setPercent((e as CustomEvent<number>).detail);
    window.addEventListener(ZOOM_CHANGED, onZoom);
    return () => { live = false; window.removeEventListener(ZOOM_CHANGED, onZoom); };
  }, [here]);
  return here ? percent : null;
}

/** Call before a zoom; call the result after it to scroll the buttons back to the same height on screen.
 *  A share of the window height, because zoom changes what a CSS pixel is. */
function holdInPlace(el: HTMLElement | null): () => void {
  if (!el) return () => {};
  const share = el.getBoundingClientRect().top / window.innerHeight;
  // Two frames: the new size is laid out after the answer arrives.
  return () => requestAnimationFrame(() => requestAnimationFrame(() => {
    let box = el.parentElement;
    while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    if (box) box.scrollTop += el.getBoundingClientRect().top - share * window.innerHeight;
  }));
}

export function TextSizeRow() {
  const percent = useTextSize();
  const controls = useRef<HTMLDivElement>(null);
  if (percent === null) return null;
  // A screen with no real zoom (the workbench's stand-in) answers something else: keep the last number.
  const press = (change: () => Promise<number>) => () => {
    const stay = holdInPlace(controls.current);
    void change().then((p) => { if (typeof p === 'number') { window.dispatchEvent(new CustomEvent(ZOOM_CHANGED, { detail: p })); stay(); } });
  };
  return (
    <SettingRow
      variant="item"
      title="Text size"
      description="Makes everything bigger or smaller"
      control={
        <div ref={controls} className="flex items-center gap-1">
          <Button size="icon" variant="secondary" aria-label="Smaller text" onClick={press(() => window.claude.zoom.zoomOut())}>−</Button>
          <Button size="sm" variant="ghost" className="min-w-[3rem] justify-center tabular-nums" aria-label={`Reset text size (now ${percent}%)`} onClick={press(() => window.claude.zoom.reset())}>{percent}%</Button>
          <Button size="icon" variant="secondary" aria-label="Bigger text" onClick={press(() => window.claude.zoom.zoomIn())}>+</Button>
        </div>
      }
    />
  );
}
