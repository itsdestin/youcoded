// ProjectName.tsx — a project folder's name, with " (Not Available)" after it when the project is not on this device (owner deck mesh-sync-talk-only-offer, 2026-12-10).
// WHY two spans: when the row is narrow the NAME is what shortens (with an ellipsis); the mark never does, so it always reads whole (live run: "projT (Not Availab…").
import { NOT_AVAILABLE } from '../utils/project-availability';

/** `keep`: the characters of the name that always show, for a row that has to squeeze it. A short name is never shortened. */
export function ProjectName({ name, missing, className, keep }: { name: string; missing?: boolean; className?: string; keep?: number }) {
  if (!missing && keep === undefined) return <span className={`truncate ${className ?? ''}`}>{name}</span>;
  const floor = keep ?? 12;
  // WHY a grid: its track gives the row an exact minimum (the floor plus the mark) without estimating the mark's width, so nothing is clipped and no gap is left after a short name
  const columns = `${name.length <= floor ? 'max-content' : `minmax(${floor}ch, max-content)`}${missing ? ' max-content' : ''}`;
  return (
    <span className={`grid items-baseline ${className ?? ''}`} /* WHY inline: a ch width has no scale token */ style={{ gridTemplateColumns: columns }}>
      <span className={name.length <= floor ? 'whitespace-nowrap' : 'truncate'}>{name}</span>
      {missing && <span className="whitespace-pre">{'\u00A0'}{NOT_AVAILABLE}</span>}
    </span>
  );
}
