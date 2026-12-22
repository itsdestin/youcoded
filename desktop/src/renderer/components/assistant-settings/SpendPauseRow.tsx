import type { AvailabilityData } from '../model/availability';
import type { ModelChoice } from '../model/ModelPicker';
import { parseSpendPause } from '../../../shared/spend-pause';
import { ErrorState, FieldError, FieldRow, TypeableSelect } from '../ui';
import { useSavedNumber } from './useSavedNumber';

const dollars = (usd: number) => `$${usd.toFixed(2)}`;
const OPTIONS = [
  { value: '', label: 'Off' },
  ...[0.5, 1, 2, 5, 10].map((usd) => ({ value: dollars(usd), label: dollars(usd) })),
];

/** The default model's name when it has no published price, so no spend on it can be estimated. Null when it is
 *  priced, never counted anyway (local, ChatGPT plan, another assistant), or the lists have not loaded. */
function unpricedDefault(choice: ModelChoice, avail: AvailabilityData & { loaded: boolean }): string | null {
  if (!('providerId' in choice) || !avail.loaded) return null;
  const type = avail.providers.find((p) => p.id === choice.providerId)?.type;
  if (!type || type === 'local-engine' || type === 'chatgpt') return null;
  const row = avail.catalog.find((m) => m.providerId === choice.providerId && m.id === choice.modelId);
  return row?.pricing ? null : row?.label ?? choice.modelId;
}

export default function SpendPauseRow({ choice, avail }: { choice: ModelChoice; avail: AvailabilityData & { loaded: boolean } }) {
  const api = window.claude.native;
  const { saved, loading, disabled, ioError, validationError, save, retry, reject } = useSavedNumber({
    read: api.getSpendPause, write: api.setSpendPause,
    loadFailed: "The spending pause couldn't be loaded.",
    saveFailed: "The spending pause couldn't be saved. Your previous setting is kept.",
  });
  const commit = (raw: string): boolean => {
    if (raw.trim() === '') { save(null); return true; }
    const value = parseSpendPause(raw);
    if (value === null) {
      reject('Enter a dollar amount from 0.01 to 10,000, or choose Off.');
      return false;
    }
    save(value);
    return true;
  };
  const unpriced = saved === null ? null : unpricedDefault(choice, avail);
  return <FieldRow title="Spending pause" hint="Pause after spending about this much in one reply. The amount is an estimate checked between steps, so a reply can go somewhat over. Local models, ChatGPT-plan models and Claude Code chats never pause.">
    <TypeableSelect aria-label="Spending pause" placeholder="Off" options={OPTIONS} value={saved === null ? '' : dollars(saved)} onCommit={commit} disabled={disabled} />
    {loading && <p className="text-3xs text-fg-muted">Loading…</p>}
    {unpriced && <p className="text-3xs text-fg-muted">{unpriced} has no published price, so its spending can't be estimated and it won't pause.</p>}
    {validationError && <FieldError as="p">{validationError}</FieldError>}
    {ioError && <ErrorState variant="inline" message={ioError} onRetry={retry} />}
  </FieldRow>;
}
