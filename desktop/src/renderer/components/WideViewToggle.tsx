import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ChatIcon, TerminalIcon } from './Icons';
import { Tooltip } from './ui';
import { ON_INSET_CONTROL } from './header/control-states';

export type ViewMode = 'chat' | 'terminal';

export interface WideViewToggleProps {
  viewMode: ViewMode;
  onToggleView: (view: ViewMode) => void;
  showLabels: boolean;
}

export type ToggleEndpoints = Record<ViewMode, { left: number; width: number }>;

export interface ToggleMeasurementInput {
  container: DOMRect;
  chat: DOMRect;
  terminal: DOMRect;
}

const GEOMETRY_TOLERANCE_PX = 0.5;

export function measureToggleEndpoints({
  container,
  chat,
  terminal,
}: ToggleMeasurementInput): ToggleEndpoints | null {
  const values = [
    container.left, container.width, container.height,
    chat.left, chat.width,
    terminal.left, terminal.width,
  ];
  if (values.some(value => !Number.isFinite(value))) return null;
  if (container.width <= 0 || container.height <= 0 || chat.width <= 0 || terminal.width <= 0) {
    return null;
  }
  return {
    chat: { left: chat.left - container.left, width: chat.width },
    terminal: { left: terminal.left - container.left, width: terminal.width },
  };
}

export function endpointsEqual(
  current: ToggleEndpoints | null,
  next: ToggleEndpoints,
  tolerance = GEOMETRY_TOLERANCE_PX,
): boolean {
  if (!current) return false;
  return (['chat', 'terminal'] as const).every(mode =>
    Math.abs(current[mode].left - next[mode].left) <= tolerance
      && Math.abs(current[mode].width - next[mode].width) <= tolerance,
  );
}

// The visible row and both sizing rows must share these exactly or the endpoints land wrong.
// No `position` here: Tailwind emits `.relative` after `.absolute`, which would win.
const ROW_CLASS = 'flex bg-inset rounded-md p-0.5 gap-0.5';
const CONTAINER_CLASS = `relative ${ROW_CLASS}`;
const BUTTON_LAYOUT_CLASS = 'px-1.5 sm:px-2.5 py-1 rounded-[var(--radius-toggle)] flex items-center gap-1.5';
const LABEL_LAYOUT_CLASS = 'text-xs font-medium overflow-hidden whitespace-nowrap';
const ICON_CLASS = 'w-3.5 h-3.5 shrink-0';
const CHAT_LABEL_MAX = '3rem';
const TERMINAL_LABEL_MAX = '4.5rem';

// `shrink-0` is load-bearing: an endpoint box must measure its active width, not be squeezed to
// the container (which animates during the label rollout). Not on BUTTON_LAYOUT_CLASS, which
// visible buttons share.
const ENDPOINT_BOX_CLASS = `${BUTTON_LAYOUT_CLASS} shrink-0`;

interface EndpointRowProps {
  mode: ViewMode;
  showLabels: boolean;
  activeRef: React.RefObject<HTMLDivElement | null>;
}

/** An inert copy of the toggle in a finished state (no transitions), so the ResizeObserver sees
 *  only real geometry changes. */
function EndpointRow({ mode, showLabels, activeRef }: EndpointRowProps) {
  const chatActive = mode === 'chat';
  return (
    <div className={`${ROW_CLASS} absolute inset-0`}>
      <div
        ref={chatActive ? activeRef : undefined}
        className={ENDPOINT_BOX_CLASS}
        data-testid={chatActive ? 'chat-endpoint' : undefined}
      >
        <ChatIcon className={ICON_CLASS} />
        <span
          data-sizing-label
          className={`${LABEL_LAYOUT_CLASS} ${showLabels ? 'inline-block' : 'hidden'}`}
          style={{ maxWidth: chatActive ? CHAT_LABEL_MAX : '0' }}
        >Chat</span>
      </div>
      <div
        ref={!chatActive ? activeRef : undefined}
        className={ENDPOINT_BOX_CLASS}
        data-testid={!chatActive ? 'terminal-endpoint' : undefined}
      >
        <TerminalIcon className={ICON_CLASS} />
        <span
          data-sizing-label
          className={`${LABEL_LAYOUT_CLASS} ${showLabels ? 'inline-block' : 'hidden'}`}
          style={{ maxWidth: !chatActive ? TERMINAL_LABEL_MAX : '0' }}
        >Terminal</span>
      </div>
    </div>
  );
}

export default function WideViewToggle({
  viewMode,
  onToggleView,
  showLabels,
}: WideViewToggleProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chatEndpointRef = useRef<HTMLDivElement>(null);
  const terminalEndpointRef = useRef<HTMLDivElement>(null);
  const endpointsRef = useRef<ToggleEndpoints | null>(null);
  const measureFrameRef = useRef<number | null>(null);
  const syncEndFrameRef = useRef<number | null>(null);
  const [endpoints, setEndpoints] = useState<ToggleEndpoints | null>(null);
  const [geometrySyncing, setGeometrySyncing] = useState(true);

  const measure = useCallback(() => {
    const container = containerRef.current;
    const chat = chatEndpointRef.current;
    const terminal = terminalEndpointRef.current;
    if (!container || !chat || !terminal) return;

    const next = measureToggleEndpoints({
      container: container.getBoundingClientRect(),
      chat: chat.getBoundingClientRect(),
      terminal: terminal.getBoundingClientRect(),
    });
    // Ignore an invalid sample (detached, zero-size), or the indicator collapses.
    if (!next || endpointsEqual(endpointsRef.current, next)) return;

    // Geometry maintenance, not a selection: suppress the slide for this commit.
    endpointsRef.current = next;
    setGeometrySyncing(true);
    setEndpoints(next);
    if (syncEndFrameRef.current !== null) cancelAnimationFrame(syncEndFrameRef.current);
    syncEndFrameRef.current = requestAnimationFrame(() => {
      syncEndFrameRef.current = null;
      setGeometrySyncing(false);
    });
  }, []);

  const scheduleMeasure = useCallback(() => {
    if (measureFrameRef.current !== null) return;
    measureFrameRef.current = requestAnimationFrame(() => {
      measureFrameRef.current = null;
      measure();
    });
  }, [measure]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const chat = chatEndpointRef.current;
    const terminal = terminalEndpointRef.current;
    if (!container || !chat || !terminal) return;

    // Measure these inert copies, never the visible buttons or container: following the
    // animating button stutters or teleports.
    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(chat);
    observer.observe(terminal);
    return () => {
      observer.disconnect();
      // Null it, or a re-run would think a frame is still pending.
      if (measureFrameRef.current !== null) cancelAnimationFrame(measureFrameRef.current);
      measureFrameRef.current = null;
      if (syncEndFrameRef.current !== null) cancelAnimationFrame(syncEndFrameRef.current);
      syncEndFrameRef.current = null;
    };
  }, [measure, scheduleMeasure]);

  // Read at render, so a mid-selection correction uses the newest viewMode.
  const activeEndpoint = endpoints?.[viewMode] ?? null;

  return (
    // data-view-toggle: ViewToggleHint's target (both variants carry it).
    <div
      ref={containerRef}
      data-testid="wide-view-toggle"
      data-view-toggle
      data-geometry-syncing={geometrySyncing ? 'true' : undefined}
      className={`${CONTAINER_CLASS} wide-view-toggle`}
    >
      <div
        data-testid="toggle-indicator"
        className="wide-view-toggle-indicator absolute top-0.5 bottom-0.5 bg-accent rounded-[var(--radius-toggle)] transition-[left,width] duration-300 ease-in-out"
        style={{
          left: activeEndpoint ? `${activeEndpoint.left}px` : undefined,
          width: activeEndpoint ? `${activeEndpoint.width}px` : undefined,
          // Hidden until this mount has measured itself.
          opacity: activeEndpoint ? 1 : 0,
        }}
      />
      {/* Tooltip matters in icon-only mode. */}
      <Tooltip text="Chat" placement="bottom">
      <button
        type="button"
        aria-label="Chat"
        aria-pressed={viewMode === 'chat'}
        onClick={() => onToggleView('chat')}
        className={`relative z-10 ${BUTTON_LAYOUT_CLASS} transition-colors duration-300 ${
          viewMode === 'chat' ? 'text-on-accent' : ON_INSET_CONTROL
        }`}
      >
        <ChatIcon className={ICON_CLASS} />
        <span
          data-testid="chat-label"
          className={`wide-view-toggle-label ${LABEL_LAYOUT_CLASS} transition-[max-width,opacity] duration-300 ease-in-out ${showLabels ? 'inline-block' : 'hidden'}`}
          style={{ maxWidth: viewMode === 'chat' ? CHAT_LABEL_MAX : '0', opacity: viewMode === 'chat' ? 1 : 0 }}
        >Chat</span>
      </button>
      </Tooltip>
      <Tooltip text="Terminal" placement="bottom">
      <button
        type="button"
        aria-label="Terminal"
        aria-pressed={viewMode === 'terminal'}
        onClick={() => onToggleView('terminal')}
        className={`relative z-10 ${BUTTON_LAYOUT_CLASS} transition-colors duration-300 ${
          viewMode === 'terminal' ? 'text-on-accent' : ON_INSET_CONTROL
        }`}
      >
        <TerminalIcon className={ICON_CLASS} />
        <span
          data-testid="terminal-label"
          className={`wide-view-toggle-label ${LABEL_LAYOUT_CLASS} transition-[max-width,opacity] duration-300 ease-in-out ${showLabels ? 'inline-block' : 'hidden'}`}
          style={{ maxWidth: viewMode === 'terminal' ? TERMINAL_LABEL_MAX : '0', opacity: viewMode === 'terminal' ? 1 : 0 }}
        >Terminal</span>
      </button>
      </Tooltip>
      {/* Inert measuring layer: never paints, takes no tab stop, adds no intrinsic width. */}
      <div
        data-testid="toggle-sizing-layer"
        data-labels={showLabels ? 'shown' : 'hidden'}
        aria-hidden="true"
        className="absolute inset-0 invisible pointer-events-none"
      >
        <EndpointRow mode="chat" showLabels={showLabels} activeRef={chatEndpointRef} />
        <EndpointRow mode="terminal" showLabels={showLabels} activeRef={terminalEndpointRef} />
      </div>
    </div>
  );
}
