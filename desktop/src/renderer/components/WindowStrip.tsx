// Drag area and window buttons for the screens that come before (or replace) the app header: setup, the loading
// screen and the crash screen. The window is frameless, so without this it could not be moved or closed.
import React, { useRef } from 'react';
import { CaptionButtons, MacTrafficLights, showCaptionButtons } from './HeaderBar';
import { getCapabilities } from '../platform';

export function WindowStrip() {
  const ref = useRef<HTMLDivElement>(null);
  // A phone or a browser tab has its own window controls, and the strip would only cover the screen's top.
  if (!getCapabilities().nativeWindows) return null;
  return (
    <div
      ref={ref}
      className="absolute top-0 inset-x-0 z-10 flex items-center justify-end h-10 px-2 sm:px-3 select-none"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <MacTrafficLights headerRef={ref} />
      {showCaptionButtons() && <div className="overlay-no-drag"><CaptionButtons /></div>}
    </div>
  );
}
