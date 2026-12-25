// A listing's two facts, kept separate so the reason is visible: ScanBadge (was it checked)
// and SourceBadge (where it came from). Icon plus neutral text, never coloured text; the
// amber shield is the one hardcoded colour.
import type { CatalogMeta, ScanStatus } from '../../../shared/catalog-types';
import { OriginIcon } from './type-icons';
import { Chip, CHIP } from '../ui';
import { Tooltip } from '../ui';

// Never claim "Verified": no publisher check exists anywhere. Naming the list it was mirrored
// from is all that is true, and it takes no shield, so it cannot read as a safety mark.
const SOURCE_LABEL: Record<string, string> = {
  'anthropics/claude-plugins-official': 'Anthropic',
  'github/awesome-copilot': 'GitHub',
  'Docker MCP Catalog': 'Docker',
  'PatrickJS/awesome-cursorrules': 'awesome-cursorrules',
};

/** Null when we published it ourselves. */
export function sourceLabel(origin: CatalogMeta['origin']): string | null {
  if (origin.tier === 'youcoded') return 'YouCoded';
  const from = origin.mirroredFrom;
  if (!from) return null;
  // An unmapped upstream still reads as a name.
  return SOURCE_LABEL[from] ?? from.split('/').pop() ?? from;
}

export function sourceExplainer(origin: CatalogMeta['origin']): string {
  if (origin.tier === 'youcoded') return 'Made and maintained by the YouCoded team.';
  const name = sourceLabel(origin);
  // Claims nothing about the publisher or safety.
  return `Listed because ${name} carries it in their catalogue. That is where it came from — it is not a check of who published it, or of what the code does.`;
}

export const SCAN_LABEL: Record<ScanStatus, string> = {
  checked: 'Scanned',
  caution: 'Caution',
  unchecked: 'Not reviewed',
};

/** `beside`: shown inside "What this can do" itself, so it must not send the person there. */
export function scanExplainer(scan: CatalogMeta['scan'], beside = false): string {
  const n = scan.findings?.length ?? 0;
  if (scan.status === 'checked') {
    return `An automatic check read every file in this version${scan.checkedAt ? ` on ${new Date(scan.checkedAt).toLocaleDateString()}` : ''} and found nothing suspicious. No scan is perfect${beside ? '.' : ' — see "What this can do" for what it actually does.'}`;
  }
  if (scan.status === 'caution') {
    return `The automatic check found ${n} thing${n === 1 ? '' : 's'} worth reading before you install — they are listed ${beside ? 'above' : 'under "What this can do"'}.`;
  }
  // "Not reviewed" must hand the check back to the person with something to look at.
  return `We haven't reviewed this one — ${beside ? '' : 'read "What this can do" and '}look at the source before you install it.`;
}

const BADGE = CHIP;

/** Tick, exclamation, or empty outline. */
export function ShieldIcon({ status, size = 12 }: { status: ScanStatus; size?: number }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" {...common} aria-hidden>
      <path d="M12 2l8 3v6c0 5-3.5 9.5-8 11-4.5-1.5-8-6-8-11V5z" />
      {status === 'checked' && <path d="M8.5 12l2.5 2.5 4.5-5" />}
      {status === 'caution' && <path d="M12 8v5M12 16.5v.5" />}
    </svg>
  );
}

const SHIELD_TONE: Record<ScanStatus, string> = {
  checked: 'text-fg-dim',
  caution: 'text-warning-fg',
  unchecked: 'text-fg-muted',
};

export function ScanBadge({ scan, size = 'sm', responsiveLabel = false }: { scan: CatalogMeta['scan']; size?: 'sm' | 'md'; responsiveLabel?: boolean }) {
  const n = scan.findings?.length ?? 0;
  const label = scan.status === 'caution' && n > 0 ? `${SCAN_LABEL.caution} ${n}` : SCAN_LABEL[scan.status];
  return (
    <Chip className={size === 'md' ? 'text-xs px-2' : ''} title={scanExplainer(scan)} aria-label={label} data-scan={scan.status}>
      <span className={`inline-flex ${SHIELD_TONE[scan.status]}`}><ShieldIcon status={scan.status} size={size === 'md' ? 14 : 12} /></span>
      {/* `responsiveLabel`: shield only when narrow. Zero width, not `hidden`, so the chip keeps its
          line height. */}
      <span className={responsiveLabel ? 'max-sm:w-0 max-sm:-ml-1 max-sm:overflow-hidden' : undefined}>{label}</span>
    </Chip>
  );
}

export function AuthorBadge({ author, size = 'sm' }: { author: string; size?: 'sm' | 'md' }) {
  return (
    // Lets the chip shrink and truncate.
    <Tooltip text={`Published by ${author}`}>
      <span className={`${size === 'md' ? `${BADGE} text-xs px-2` : BADGE} max-w-[9rem] min-w-[3.75rem] overflow-hidden`} data-author>
        <span className="text-fg-dim inline-flex" aria-hidden>
          <svg width={size === 'md' ? 14 : 12} height={size === 'md' ? 14 : 12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="8" r="4" />
            <path d="M4 21a8 8 0 0 1 16 0" />
          </svg>
        </span>
        <span className="truncate min-w-0">{author}</span>
      </span>
    </Tooltip>
  );
}

/** Renders nothing when there is nothing true to say. */
export function SourceBadge({ origin, size = 'sm' }: { origin: CatalogMeta['origin']; size?: 'sm' | 'md' }) {
  const label = sourceLabel(origin);
  if (!label) return null;
  return (
    <Tooltip text={sourceExplainer(origin)}>
      <span className={size === 'md' ? `${BADGE} text-xs px-2` : BADGE} data-origin={origin.tier} data-source={label}>
        <span className="text-fg-dim inline-flex" aria-hidden><OriginIcon tier={origin.tier} size={size === 'md' ? 14 : 12} /></span>
        {label}
      </span>
    </Tooltip>
  );
}
