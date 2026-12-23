import { useSecondsTick } from '../hooks/useSecondsTick';

// Shown during /compact, which takes 10-30s with no other sign of life.

interface Props {
  startedAt: number;
}

export default function CompactingCard({ startedAt }: Props) {
  const now = useSecondsTick(true);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));

  return (
    <div className="flex justify-start px-4 py-2">
      <div className="flex items-center gap-3 bg-inset border border-edge-dim rounded-2xl rounded-bl-sm px-4 py-3 text-fg-2">
        <div className="w-3 h-3 rounded-full bg-accent animate-pulse" />
        <div>
          <div className="text-sm font-medium">Summarizing the conversation…</div>
          <div className="text-xs text-fg-muted">
            Summarizing earlier messages to free up context · {elapsed}s
          </div>
        </div>
      </div>
    </div>
  );
}
