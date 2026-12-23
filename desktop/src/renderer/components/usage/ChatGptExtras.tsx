// What ChatGPT reports beyond its two plan bars: a limit on one model, and extra credits. Nothing is drawn when
// it reports neither. Shared by the Cloud providers ChatGPT card and the usage view.
import { WindowRow } from '../plan-windows';
import type { ChatGptUsageExtras } from '../../../shared/usage-types';

/** A label and its figure on one line. */
export function UsageLine({ label, value }: { label: string; value: string }) {
  return (
    <p className="flex justify-between gap-2 text-xs">
      <span className="text-fg-muted">{label}</span>
      <span className="text-fg-2 tabular-nums">{value}</span>
    </p>
  );
}

export function ChatGptExtras({ extras }: { extras: ChatGptUsageExtras | null | undefined }) {
  if (!extras?.modelLimits?.length && !extras?.credits) return null;
  return (
    <div className="space-y-2">
      {extras.modelLimits?.map((l) => (
        <WindowRow key={l.model} label={`${l.model}'s own limit`} win={{ utilization: l.utilization, resets_at: l.resets_at }} />
      ))}
      {extras.credits && (
        <UsageLine label="Extra credits"
          value={extras.credits.unlimited ? 'Unlimited' : `${extras.credits.balance.toLocaleString()} credits left`} />
      )}
    </div>
  );
}
