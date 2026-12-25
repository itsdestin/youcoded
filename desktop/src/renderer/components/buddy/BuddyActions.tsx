import React from 'react';
/**
 * Icons of the buddy panel's four actions, in the app's stroke style. All four fill the same
 * 16-unit height, centred; keep a new one to that.
 */
const ICON = {
  width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
} as const;

export function ScreenshotIcon() {
  return (
    <svg {...ICON}>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M12 16v3.5M8.5 20h7M6.5 9V7h2M15.5 7h2v2M17.5 11v2h-2M8.5 13h-2v-2" />
    </svg>
  );
}
/** Not bare diagonal arrows: those mean the size button. */
export function OpenIcon() {
  return (
    <svg {...ICON}>
      <path d="M11 5H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5M3 9h6" />
      <path d="M5.6 7h.01M8 7h.01" />
      <path d="M15 3h6v6M21 3l-8 8" />
    </svg>
  );
}
export function SizeIcon() {
  return <svg {...ICON}><path d="M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6" /></svg>;
}
/** The mask cuts an even gap. Its id is per instance: the row can be drawn twice on a page. */
export function HideIcon() {
  const id = `buddy-eye${React.useId().replace(/:/g, '')}`;
  return (
    <svg {...ICON}>
      <mask id={id}><rect width="24" height="24" fill="white" /><path d="M4.5 4.5l15 15" stroke="black" strokeWidth="4.6" /></mask>
      <g mask={`url(#${id})`}>
        <path d="M2.5 12C4.6 8 8 6 12 6s7.4 2 9.5 6c-2.1 4-5.5 6-9.5 6S4.6 16 2.5 12z" />
        <circle cx="12" cy="12" r="2.6" />
      </g>
      <path d="M4.5 4.5l15 15" />
    </svg>
  );
}
