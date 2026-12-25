import { Button } from './ui';
import { getCapabilities } from '../platform';
import { agentSearched, showOtherAgents } from './linked-agents-nav';

/** Above search results that name an outside agent. Only on the computer that runs those programs. */
export default function LinkedAgentSearchRow({ query, className = '', onLeave }: { query: string; className?: string; onLeave?: () => void }) {
  const name = getCapabilities().openInOs ? agentSearched(query) : null;
  if (!name) return null;
  return (
    <div className={`py-2 flex items-center gap-2 text-xs text-fg-dim ${className}`}>
      <span className="flex-1 min-w-0">Looking for the {name} program? Your assistant can hand it tasks.</span>
      <Button variant="secondary" size="sm" onClick={() => { onLeave?.(); showOtherAgents(); }}>Set up</Button>
    </div>
  );
}
