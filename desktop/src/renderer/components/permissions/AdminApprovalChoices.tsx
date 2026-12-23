import type { AdminApprovalScope } from '../../../shared/admin-approval';
import { ScopeChoices, type ScopeOption } from './ScopeChoices';
export type { AdminApprovalScope } from '../../../shared/admin-approval';

const PASSWORD = 'Password entry is still required when needed.';
const OPTIONS: Array<ScopeOption & { id: AdminApprovalScope }> = [
  { id: 'command', label: 'Only this exact command', limits: `This exact command in this project, in any permission mode. ${PASSWORD}` },
  { id: 'full-auto', label: 'Always allow in Full Auto', limits: `All passwordless admin commands, across projects and future sessions. Full Auto only. ${PASSWORD}` },
  { id: 'session', label: 'Allow all for this session', limits: `All passwordless admin commands in any permission mode. Resets when this session closes. ${PASSWORD}` },
];

export function AdminApprovalChoices({ scope, onChange, responding }: { scope: AdminApprovalScope; onChange: (scope: AdminApprovalScope) => void; responding: boolean }) {
  return <ScopeChoices options={OPTIONS} value={scope} onChange={(id) => onChange(id as AdminApprovalScope)} disabled={responding} />;
}
