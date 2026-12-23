import { Radio, RadioGroup } from '../ui';

export interface ScopeOption { id: string; label: string; limits: string; parts?: string[] }

/** How wide a lasting permission is, with what the picked one leaves out. */
export function ScopeChoices({ options, value, onChange, disabled }: { options: ScopeOption[]; value: string; onChange: (id: string) => void; disabled: boolean }) {
  const picked = options.find((o) => o.id === value);
  return (
    <>
      <RadioGroup options={options.map((o) => o.id)} value={value} onChange={onChange} aria-label="How much to allow" className="flex flex-col gap-1.5">
        {options.map((o) => (
          <label key={o.id} className="flex items-start gap-2 text-left rounded-md px-1 -mx-1 state-layer cursor-pointer">
            <Radio checked={value === o.id} onChange={() => onChange(o.id)} disabled={disabled} aria-label={o.label} tabIndex={value === o.id ? 0 : -1} className="mt-0.5" />
            <span className="text-xs text-fg break-words min-w-0">{o.label}</span>
          </label>
        ))}
      </RadioGroup>
      {picked?.parts && picked.parts.length > 0 && (
        <ul aria-label="What will be remembered" className="pt-1.5 space-y-0.5 text-xs font-mono text-fg-2 break-all">
          {picked.parts.map((part) => <li key={part}>{part}</li>)}
        </ul>
      )}
      {picked && <p className="pt-1.5 text-xs leading-snug text-fg-2">{picked.limits}</p>}
    </>
  );
}
