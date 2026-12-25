// What an item can do to your computer, computed from its files; shown above Install. Cards
// show only the risky kinds.
import type { CatalogMeta, Capability } from '../../../shared/catalog-types';
import { RISKY_CAPABILITY_KINDS } from '../../../shared/catalog-types';
import { CapabilityIcon } from './type-icons';
import { scanExplainer } from './TrustBadges';
import { Callout } from '../ui';

const CAPABILITY_TITLE: Record<Capability['kind'], string> = {
  shell: 'Runs commands',
  network: 'Uses the internet',
  secret: 'Needs a key',
  files: 'Reads or writes files',
  auto: 'Runs on its own',
  adds: 'Adds things',
};

/** Words, not glyphs. */
export function capabilityLine(capabilities: Capability[]): string | null {
  const kinds = Array.from(new Set(capabilities.map((c) => c.kind))).filter((k) => RISKY_CAPABILITY_KINDS.includes(k));
  if (kinds.length === 0) return null;
  return kinds.map((k) => CAPABILITY_TITLE[k]).join(' · ');
}

/** Says "nothing risky" rather than vanishing, which would read as "we didn't look". */
export function CapabilityList({ catalog }: { catalog: CatalogMeta }) {
  const caps = catalog.capabilities;
  const risky = caps.filter((c) => RISKY_CAPABILITY_KINDS.includes(c.kind));
  const rest = caps.filter((c) => !RISKY_CAPABILITY_KINDS.includes(c.kind));
  const findings = catalog.scan.status === 'caution' ? catalog.scan.findings ?? [] : [];
  return (
    <div className="flex flex-col gap-2 text-sm" data-capabilities>
      {caps.length === 0 && (
        <div className="flex items-center gap-2 text-fg-2">
          <span className="text-fg-dim inline-flex"><CapabilityIcon kind="adds" /></span>
          Adds instructions only — no commands, no internet, no files outside its own folder.
        </div>
      )}
      {[...risky, ...rest].map((c, i) => (
        <div key={i} className="flex items-start gap-2">
          <span className="text-fg-dim inline-flex mt-0.5 shrink-0"><CapabilityIcon kind={c.kind} /></span>
          <span className="text-fg-2">
            {c.label}
            {c.detail && <span className="text-fg-dim"> · {c.detail}</span>}
          </span>
        </div>
      ))}
      {findings.length > 0 && (
        <Callout tone="warning" title="The automatic check flagged" className="mt-1">
          <ul className="list-disc pl-4 space-y-0.5">
            {findings.map((f, i) => <li key={i}>{f}</li>)}
          </ul>
        </Callout>
      )}
      {/* The badge's words, readable where there is no hover. */}
      <p className="text-xs text-fg-dim">{scanExplainer(catalog.scan, true)}</p>
    </div>
  );
}
