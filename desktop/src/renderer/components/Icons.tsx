interface IconProps {
  className?: string;
}

/** Terminal icon — rounded rect with >_ prompt */
export function TerminalIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      <path
        d="M4 4 L20 4 A2 2 0 0 1 22 6 L22 18 A2 2 0 0 1 20 20 L4 20 A2 2 0 0 1 2 18 L2 6 A2 2 0 0 1 4 4 Z"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      />
      <path d="M6 9 L10 12 L6 15" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M12 15 L17 15" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** A robot head with ears: the Subagents / Specialists chip at rest. */
export function SubagentsIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="6" width="14" height="13" rx="3.5" />
      <path d="M1.8 11v3.5M22.2 11v3.5" />
      <circle cx="9.4" cy="12.5" r="1.7" fill="currentColor" stroke="none" />
      <circle cx="14.6" cy="12.5" r="1.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** A prompt in a window: the Commands chip at rest. Not TerminalIcon, whose thin lines fade at 12px. */
export function CommandsIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="4" width="20" height="16" rx="2.5" />
      <path d="M6.5 9l3.5 3-3.5 3M12.5 15H17" />
    </svg>
  );
}

/** Chat icon — speech bubble with three dots */
export function ChatIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      <path
        d="M4 5 L20 5 A2 2 0 0 1 22 7 L22 15 A2 2 0 0 1 20 17 L10 17 L6 20 L7 17 L4 17 A2 2 0 0 1 2 15 L2 7 A2 2 0 0 1 4 5 Z"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      />
      <path d="M8.5 11 L8.5 11.01" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M12 11 L12 11.01" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M15.5 11 L15.5 11.01" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

/** A chat bubble with a play triangle: "continue this conversation" (Resume at phone width). */
export function ChatResumeIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      <path
        d="M4 5 L20 5 A2 2 0 0 1 22 7 L22 15 A2 2 0 0 1 20 17 L10 17 L6 20 L7 17 L4 17 A2 2 0 0 1 2 15 L2 7 A2 2 0 0 1 4 5 Z"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      />
      <path d="M10 8.2 L15.4 11 L10 13.8 Z" strokeWidth="1.6" strokeLinejoin="round" fill="currentColor" />
    </svg>
  );
}

/** Paperclip attachment icon */
export function AttachIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      <path
        d="M15.5 6 L15.5 15.5 A3.5 3.5 0 0 1 8.5 15.5 L8.5 7 A2 2 0 0 1 12.5 7 L12.5 15.5 A0.5 0.5 0 0 1 11.5 15.5 L11.5 8.5"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  );
}

/** Globe icon — the Browser (the assistant's own web browser) */
export function GlobeIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
    </svg>
  );
}

/** Back / forward arrows and reload — the Browser panel's page buttons */
export function BackIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5" /><path d="M11 6l-6 6 6 6" />
    </svg>
  );
}

export function ForwardIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" /><path d="M13 6l6 6-6 6" />
    </svg>
  );
}

/** Stop loading — the Browser's Reload button while a page loads. */
export function StopIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 6 6 18" /><path d="M6 6l12 12" />
    </svg>
  );
}

export function ReloadIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" />
    </svg>
  );
}

/** Game controller icon — handheld style */
export function GamepadIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      {/* Body */}
      <rect x="5" y="3" width="14" height="18" rx="2.5" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      {/* Screen */}
      <rect x="8" y="6" width="8" height="5" rx="1" strokeWidth="1.4" />
      {/* D-pad */}
      <path d="M9 15.5 L11 15.5" strokeWidth="2" strokeLinecap="round" />
      <path d="M10 14.5 L10 16.5" strokeWidth="2" strokeLinecap="round" />
      {/* Buttons */}
      <path d="M14.5 15 L14.5 15.01" strokeWidth="2.8" strokeLinecap="round" />
      <path d="M16.5 16.5 L16.5 16.51" strokeWidth="2.8" strokeLinecap="round" />
    </svg>
  );
}

/** Compass icon — circle with needle, used for command drawer entry */
export function CompassIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      <circle cx="12" cy="12" r="10" strokeWidth="1.8" />
      <polygon
        points="16.24,7.76 14.12,14.12 7.76,16.24 9.88,9.88"
        strokeWidth="1.5"
        strokeLinejoin="round"
        fill="currentColor"
        opacity="0.3"
      />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Status: complete — subtle rounded check */
export function CheckIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" opacity="0.6">
      <circle cx="12" cy="12" r="9" strokeWidth="1.5" />
      <path d="M8 12.5 L11 15.5 L16.5 9" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Status: failed — subtle rounded X */
export function FailIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" opacity="0.6">
      <circle cx="12" cy="12" r="9" strokeWidth="1.5" />
      <path d="M9 9 L15 15 M15 9 L9 15" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** Status: over, and nobody said how (Antigravity's sub-agents) — StoppedIcon's circle with nothing in it: no tick, cross or stop. */
export function EndedIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" opacity="0.6" data-icon="ended">
      <circle cx="12" cy="12" r="9" strokeWidth="1.5" />
    </svg>
  );
}

/** A stopped (interrupted) helper: circle + square. */
export function StoppedIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" opacity="0.6">
      <circle cx="12" cy="12" r="9" strokeWidth="1.5" />
      <rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function QuestionIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" opacity="0.6">
      <circle cx="12" cy="12" r="9" strokeWidth="1.5" />
      <path d="M9.5 9.5a3 3 0 0 1 5 1.5c0 1.5-2.5 2-2.5 2" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="12" cy="17" r="0.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Note: a written page, shown instead of the check on a successful Skill card. */
export function NoteIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" opacity="0.6">
      {/* Page outline with a folded top-right corner — document silhouette */}
      <path
        d="M6 3 L 15 3 L 19 7 L 19 21 L 6 21 Z"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
      />
      {/* Folded corner — the diagonal flap */}
      <path
        d="M15 3 L 15 7 L 19 7"
        strokeWidth="1.2" strokeLinejoin="round"
      />
      {/* Scribbled line 1 — full width */}
      <path
        d="M8 11 Q 9 10.5, 10 11 Q 11 11.5, 12 11 Q 13 10.5, 14 11 Q 15 11.5, 16 11"
        strokeWidth="1.2" strokeLinecap="round"
      />
      {/* Scribbled line 2 — full width */}
      <path
        d="M8 14 Q 9 13.5, 10 14 Q 11 14.5, 12 14 Q 13 13.5, 14 14 Q 15 14.5, 16 14"
        strokeWidth="1.2" strokeLinecap="round"
      />
      {/* Scribbled line 3 — short (paragraph end) */}
      <path
        d="M8 17 Q 9 16.5, 10 17 Q 11 17.5, 12 17"
        strokeWidth="1.2" strokeLinecap="round"
      />
    </svg>
  );
}

/** Chevron — used for expand/collapse toggles */
export function ChevronIcon({ className = 'w-3.5 h-3.5', expanded = false }: IconProps & { expanded?: boolean }) {
  return (
    <svg
      className={`${className} transition-transform ${expanded ? 'rotate-180' : ''}`}
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.4"
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
    </svg>
  );
}

/** Fast mode icon — stylized bolt in the line-art style (not the filled ⚡ emoji) */
export function FastIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor">
      <path
        d="M13 3 L5 13.5 L11 13.5 L10 21 L19 9.5 L13 9.5 L13 3 Z"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  );
}

// The composer's mic; matches AttachIcon.
export function MicIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" />
      <path d="M12 18v3M9 21h6" />
    </svg>
  );
}

/** Show / hide a password field's text. */
export function EyeIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 12 C5 7 8.5 5 12 5 C15.5 5 19 7 21.5 12 C19 17 15.5 19 12 19 C8.5 19 5 17 2.5 12 Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function EyeOffIcon({ className = 'w-4 h-4' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 12 C5 7 8.5 5 12 5 C15.5 5 19 7 21.5 12 C19 17 15.5 19 12 19 C8.5 19 5 17 2.5 12 Z" />
      <circle cx="12" cy="12" r="3" />
      <path d="M4 4 L20 20" />
    </svg>
  );
}
