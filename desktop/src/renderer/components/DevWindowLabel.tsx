// The dev window's name on the welcome screen (null in the built app), since the
// status bar only names it once a session is open.
import React from 'react';

export function DevWindowLabel() {
  const label = window.claude?.devLabel;
  if (!label) return null;
  return (
    <span className="text-xs text-fg-2 px-2.5 py-0.5 rounded-sm border border-edge-dim bg-inset select-none" data-dev-window-label>
      Dev window · <span className="text-fg font-medium">{label}</span>
    </span>
  );
}
