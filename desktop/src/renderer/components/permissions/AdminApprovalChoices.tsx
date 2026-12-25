import type { AdminApprovalScope } from '../../../shared/admin-approval';
import { ScopeChoices, type ScopeOption } from './ScopeChoices';
export type { AdminApprovalScope } from '../../../shared/admin-approval';

const OPTIONS: Array<ScopeOption & { id: AdminApprovalScope }> = [
  { id: 'command', label: 'Only this exact command', limits: 'In this project, in any permission mode.' },
  { id: 'full-auto', label: 'Always allow in Full auto', limits: 'Every passwordless admin command, in every project and future session. Full auto only.' },
  { id: 'session', label: 'Allow all for this session', limits: 'Every passwordless admin command, in any permission mode, until this session closes.' },
];

export function AdminApprovalChoices({ scope, onChange, responding }: { scope: AdminApprovalScope; onChange: (scope: AdminApprovalScope) => void; responding: boolean }) {
  return <ScopeChoices options={OPTIONS} value={scope} onChange={(id) => onChange(id as AdminApprovalScope)} disabled={responding} />;
}
