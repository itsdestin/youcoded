// Icons and button classes for the ProjectDetailOverlay header tools, so the artifact,
// conversation and context views look the same.
import React from 'react';
import { buttonClasses } from '../ui';

// The shared Button's classes, so these read like every other button.
// Primary action (Edit / Save / Resume / Confirm).
export const TOOL_BTN_ACCENT = buttonClasses('primary', 'md');

// Secondary (Reveal / Copy path / Cancel / Open transcript / Exclude).
export const TOOL_BTN_NEUTRAL = buttonClasses('secondary', 'md');

function Svg({ size = 13, children }: { size?: number; children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const PencilIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </Svg>
);

export const CheckIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M20 6 9 17l-5-5" />
  </Svg>
);

export const FolderIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    {/* Same reveal glyph as the SessionDrawer top bar. */}
    <path d="M10.5 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.67.9l.81 1.2a2 2 0 0 0 1.69.9H20a2 2 0 0 1 2 2v3.5" />
    <path strokeWidth={1.5} d="M12.5 18.3s1.9-3.3 5.25-3.3S23 18.3 23 18.3s-1.9 3.3-5.25 3.3-5.25-3.3-5.25-3.3Z" />
    <circle cx="17.75" cy="18.3" r="1.3" fill="currentColor" stroke="none" />
  </Svg>
);

export const LinkIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    {/* "Copy path": same glyph as the SessionDrawer top bar. */}
    <path d="M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" />
    <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <path d="M10.5 16 13.5 10.5" />
  </Svg>
);

export const PlayIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <polygon points="6 3 20 12 6 21 6 3" />
  </Svg>
);

// External-link (box + arrow-out) — "Open externally" (OS default app).
export const ExternalLinkIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <path d="M15 3h6v6" />
    <path d="M10 14 21 3" />
  </Svg>
);

// "Share": the phone app's way out for its own files.
export const ShareFileIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <circle cx="18" cy="5" r="3" />
    <circle cx="6" cy="12" r="3" />
    <circle cx="18" cy="19" r="3" />
    <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
  </Svg>
);

// "Download": a phone cannot open or reveal a file on another computer.
export const DownloadIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <path d="M7 10l5 5 5-5" />
    <path d="M12 15V3" />
  </Svg>
);

export const SaveIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
    <path d="M17 21v-8H7v8M7 3v5h8" />
  </Svg>
);
