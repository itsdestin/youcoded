import { RadioGroup } from '../ui';

export interface ScopeOption { id: string; label: string; limits: string; parts?: string[] }

/** How wide a lasting permission is: the question cards' boxed list, each choice with what it covers. */
export function ScopeChoices({ options, value, onChange, disabled }: { options: ScopeOption[]; value: string; onChange: (id: string) => void; disabled: boolean }) {
  return (
    <RadioGroup options={options.map((o) => o.id)} value={value} onChange={onChange} aria-label="How much to allow" className="ask-panel p-1 mt-2">
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={on} aria-label={o.label} tabIndex={on ? 0 : -1} disabled={disabled} data-on={on || undefined} className="ask-option" onClick={() => onChange(o.id)}>
            <span className="h-5 flex items-center"><span className="ask-dot" data-on={on || undefined} aria-hidden="true" /></span>
            <span className="min-w-0">
              <span className="block font-medium text-fg break-words">{o.label}</span>
              {o.parts?.map((part) => <span key={part} className="block text-xs font-mono text-fg-2 break-all">{part}</span>)}
              {o.limits && <span className="block text-xs leading-snug text-fg-dim break-words">{o.limits}</span>}
            </span>
          </button>
        );
      })}
    </RadioGroup>
  );
}
