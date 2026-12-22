import { RowStatus, Tooltip } from './ui';

interface Props {
  running: number;   // count of in_progress tasks
  pending: number;   // count of pending tasks
  onOpen: () => void;
}

/**
 * StatusBar chip counting open tasks; hidden when both are 0. State shows as a dot
 * (RowStatus), never a coloured word or number.
 */
export default function OpenTasksChip({ running, pending, onOpen }: Props) {
  const total = running + pending;
  if (total === 0) return null;

  const parts: string[] = [];
  if (running > 0) parts.push(`${running} in progress`);
  if (pending > 0) parts.push(`${pending} pending`);
  const tooltip = `${parts.join(', ')} — click to view tasks`;

  return (
    <Tooltip text={tooltip}>
    <button
      onClick={onOpen}
      className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm border cursor-pointer hover:brightness-125 transition-colors"
      style={{
        backgroundColor: 'var(--inset)',
        color: 'var(--fg-muted)',
        borderColor: 'var(--edge-dim)',
      }}
      aria-label={tooltip}
    >
      <span className="hidden sm:inline">Tasks</span>
      {running > 0 && (
        <span className="inline-flex items-center gap-0.5">
          <RowStatus dotClassName="bg-green-400">{running}</RowStatus>
          <span aria-hidden>◐</span>
        </span>
      )}
      {pending > 0 && (
        <span className="inline-flex items-center gap-0.5">
          <span>{pending}</span>
          <span aria-hidden>○</span>
        </span>
      )}
    </button>
    </Tooltip>
  );
}
