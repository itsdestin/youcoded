import { useRememberedOpen } from '../hooks/useExpandAllToggle';
import type { SystemMarker as SystemMarkerData } from '../state/chat-types';

// Thin divider for /clear and /compact. A /compact summary expands on click (the chat view consumes ctrl+o).

interface Props {
  marker: SystemMarkerData;
}

export default function SystemMarker({ marker }: Props) {
  const [expanded, toggle] = useRememberedOpen(`marker:${marker.id}`);
  // An old transcript may have no usable time.
  const time = marker.timestamp > 0 ? new Date(marker.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
  const expandable = !!marker.summary;

  return (
    <div className="px-6 py-2 text-fg-muted">
      <div className="flex items-center gap-3">
        <div className="flex-1 h-px bg-edge-dim" />
        {expandable ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={expanded}
            // Narrow chats wrap so the summary action stays reachable.
            className="text-2xs whitespace-nowrap inline-flex items-center gap-1.5 hover:text-fg-2 transition-colors cursor-pointer max-sm:min-w-0 max-sm:max-w-full max-sm:flex-wrap max-sm:justify-center max-sm:whitespace-normal coarse-hit"
          >
            <svg
              width="8"
              height="8"
              viewBox="0 0 8 8"
              aria-hidden="true"
              className={`transition-transform ${expanded ? 'rotate-90' : ''}`}
            >
              <path d="M2 1 L6 4 L2 7" fill="none" stroke="currentColor" strokeWidth="1.2" />
            </svg>
            {marker.label}
            {time && <span className="ml-1 text-fg-muted normal-case tracking-normal">· {time}</span>}
            <span className="ml-1 text-fg-muted normal-case tracking-normal">
              · {expanded ? 'hide' : 'view'} summary
            </span>
          </button>
        ) : (
          <span className="text-2xs whitespace-nowrap max-sm:min-w-0 max-sm:whitespace-normal max-sm:text-center">
            {marker.label}
            {time && <span className="ml-2 text-fg-muted normal-case tracking-normal">· {time}</span>}
          </span>
        )}
        <div className="flex-1 h-px bg-edge-dim" />
      </div>
      {expandable && expanded && (
        // Pre-wrap keeps the numbered lists.
        <div className="mt-2 mx-auto max-w-3xl rounded-md border border-edge-dim bg-inset/60 px-4 py-3">
          <div className="text-xs font-medium text-fg-muted mb-2">
            Compaction summary
          </div>
          <pre className="text-xs text-fg-2 whitespace-pre-wrap break-words font-sans leading-relaxed max-h-96 overflow-y-auto scroll-mask-y">
            {marker.summary}
          </pre>
        </div>
      )}
    </div>
  );
}
