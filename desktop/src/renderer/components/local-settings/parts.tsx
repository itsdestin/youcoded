// Shared pieces of the two local-engine settings windows (every model, one model): a setting row that marks a
// value moved off its default, the floating Apply line, and the question asked on closing with changes waiting.
import React, { useCallback, useMemo, useState } from 'react';
import { AnchorTip, Button, CARD_LEVEL_1, Dialog, SectionLabel, Select, SettingRow, TextInput } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';

export function ResetIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 8a5 5 0 1 0 1.6-3.7" />
      <path d="M3 2.5V5h2.5" />
    </svg>
  );
}

export type TunedRowProps = {
  title: string;
  /** The fuller story behind the (i). */
  tip: React.ReactNode;
  description: React.ReactNode;
  control: React.ReactNode;
  /** The value differs from its default: draws the dot and the reset arrow. */
  changed: boolean;
  /** The default in the control's own words, for the reset arrow's name. */
  defaultWords: string;
  onReset: () => void;
  /** A switch: the one control narrow enough to stay beside the words on a phone. */
  toggle?: boolean;
  disabled?: boolean;
};

/** One setting. On a phone every control but a switch takes its own full line under the words. */
export function TunedRow({ title, tip, description, control, changed, defaultWords, onReset, toggle = false, disabled = false }: TunedRowProps) {
  const narrow = useNarrowViewport();
  const reset = changed && (
    <Button variant="ghost" size="icon" disabled={disabled} onClick={onReset} aria-label={`Reset ${title.toLowerCase()} to ${defaultWords}`}><ResetIcon /></Button>
  );
  const stack = narrow && !toggle;
  return (
    <SettingRow
      variant="item"
      title={(
        <span className="flex items-center gap-1.5">
          {changed && <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" role="img" aria-label="Changed from default" />}
          {title}
          <AnchorTip label={`About ${title.toLowerCase()}`} title={title} widthClass="w-72">{tip}</AnchorTip>
        </span>
      )}
      description={description}
      control={stack ? undefined : <span className="flex items-center gap-1.5 shrink-0">{reset}{control}</span>}
      below={stack ? <div className="mt-1.5 flex items-center gap-1.5"><div className="flex-1 min-w-0">{control}</div>{reset}</div> : undefined}
    />
  );
}

/** A list control at the row's standard width; full width on a phone. */
export function Choice({ label, value, options, onChange, wide = false, disabled = false }: {
  label: string; value: string; options: readonly { value: string; label: string }[]; onChange: (v: string) => void; wide?: boolean; disabled?: boolean;
}) {
  return (
    <span className={`block shrink-0 w-full ${wide ? 'sm:w-52' : 'sm:w-32'}`}>
      <Select size="sm" aria-label={label} value={value} onChange={onChange} disabled={disabled} options={options.map((o) => ({ ...o }))} />
    </span>
  );
}

/** A number box that may be left empty ("use the default"). Plain text, so a half-typed or wrong entry stays visible
 *  for the caller to judge; a `type="number"` box reports those as empty. */
export function NumberField({ label, text, placeholder, onText, invalid, disabled = false }: {
  label: string; text: string; placeholder: string; onText: (t: string) => void; invalid: boolean; disabled?: boolean;
}) {
  return (
    <TextInput size="sm" inputMode="decimal" aria-label={label} aria-invalid={invalid || undefined} placeholder={placeholder} value={text}
      disabled={disabled} onChange={(e) => onText(e.target.value)} className="w-full sm:w-28" />
  );
}

export function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="pt-1.5 px-0.5"><SectionLabel>{title}</SectionLabel></div>
      {children}
    </div>
  );
}

/** The last row of each window. */
export function ResetAllRow({ onReset, disabled }: { onReset: () => void; disabled: boolean }) {
  return (
    <SettingRow variant="item" title="Reset all" description="Puts every setting here back to its default."
      control={<Button variant="secondary" size="sm" disabled={disabled} onClick={onReset}>Reset all</Button>} />
  );
}

/** Room at the foot of the list so the floating line never hides the last row. */
export function ApplyClearance({ show }: { show: boolean }) {
  return show ? <div className="h-16" aria-hidden="true" /> : null;
}

/** Asked when a window is closed with changes waiting. Esc and ✕ mean Keep editing. */
export function WaitingChangesPrompt({ what, busy, onApply, onDiscard, onKeep }: {
  what: string; busy: boolean; onApply: () => void; onDiscard: () => void; onKeep: () => void;
}) {
  return (
    <Dialog open onClose={onKeep} title="Changes not applied" size="prompt" layer={3} busy={busy}
      noScreen="Only opens on closing a settings window with changes waiting; covered by local-settings-apply.test.tsx."
      footer={(
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="w-full" disabled={busy} onClick={onApply}>Apply</Button>
          <Button variant="danger-outline" className="w-full" disabled={busy} onClick={onDiscard}>Discard</Button>
          <Button variant="secondary" className="w-full" disabled={busy} onClick={onKeep}>Keep editing</Button>
        </div>
      )}>
      <div className={`${CARD_LEVEL_1} p-3`}>
        <p className="text-sm text-fg-2">{what}</p>
      </div>
    </Dialog>
  );
}

/**
 * Changes held until Apply. `saved` is what the engine has; `draft` holds only the keys the user moved, and a key
 * moved back to its saved value is dropped, so the count is always the number of real differences.
 */
export function useWaitingChanges<T extends object>(saved: T | null) {
  const [draft, setDraft] = useState<Partial<T>>({});
  const set = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setDraft((cur) => ({ ...cur, [key]: value }));
  }, []);
  const discard = useCallback(() => setDraft({}), []);
  const patch = useMemo(() => {
    const out: Partial<T> = {};
    if (!saved) return out;
    for (const key of Object.keys(draft) as (keyof T)[]) {
      if (draft[key] !== undefined && draft[key] !== saved[key]) out[key] = draft[key];
    }
    return out;
  }, [draft, saved]);
  const current = useMemo(() => (saved ? { ...saved, ...patch } : null), [saved, patch]);
  return { current, patch, count: Object.keys(patch).length, set, discard };
}

/** "64k" for 65536; a size that is not a whole number of k is shown in full. */
export function contextWords(tokens: number): string {
  return tokens % 1024 === 0 ? `${tokens / 1024}k` : `${tokens.toLocaleString()} tokens`;
}

export const CONTEXT_CHOICES = [16384, 32768, 65536, 131072, 262144] as const;
