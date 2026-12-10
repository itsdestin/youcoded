// ProjectName.tsx — a project folder's name, with " (Not Available)" after it when the project is not on this device (owner deck mesh-sync-talk-only-offer, 2026-12-10).
// WHY two spans: when the row is narrow the NAME is what shortens (with an ellipsis); the mark never does, so it always reads whole (live run: "projT (Not Availab…").
import { NOT_AVAILABLE } from '../utils/project-availability';

export function ProjectName({ name, missing, className }: { name: string; missing?: boolean; className?: string }) {
  if (!missing) return <span className={`truncate ${className ?? ''}`}>{name}</span>;
  return (
    <span className={`flex min-w-0 max-w-full items-baseline ${className ?? ''}`}>
      <span className="truncate min-w-0">{name}</span>
      <span className="shrink-0 whitespace-nowrap">{' '}{NOT_AVAILABLE}</span>
    </span>
  );
}
