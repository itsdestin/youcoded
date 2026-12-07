// The monitor glyph Remote access and the chat list draw, at the project chip's size and weight. One copy for every Mesh screen that names a device
// (the status-bar chip here, the Resume rows' device chip beside the project).
export function MonitorIcon({ className = 'w-3 h-3 shrink-0' }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </svg>
  );
}
