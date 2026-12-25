// What New automation opens on (shared/automation-model.ts decides); each read that fails just counts as nothing known.
import { claudeUnavailableReason, type ClaudeAccountStatus } from '../../../shared/claude-account-types';
import { pickAutomationModel } from '../../../shared/automation-model';
import type { ProposalContext } from '../../../shared/propose-automation';
import { defaultRuntime, loadLastBinding } from '../RuntimeBinding';

export async function loadAutomationStartModel(): Promise<ProposalContext['model']> {
  const api = window.claude as any;
  const read = async <T,>(f: () => Promise<T> | undefined): Promise<T | undefined> => {
    try { return await f(); } catch (e) { console.warn('[automations] start model not read:', e); return undefined; }
  };
  const [defaults, status, providers, catalog] = await Promise.all([
    read<any>(() => api?.defaults?.get?.()),
    read<ClaudeAccountStatus>(() => api?.claudeCode?.status?.()),
    read<any>(() => api?.providers?.list?.()),
    read<any>(() => api?.providers?.catalog?.()),
  ]);
  return pickAutomationModel({
    startModel: defaults?.startModel, claudeAlias: defaults?.model,
    claudeUsable: !claudeUnavailableReason(status),
    providers: Array.isArray(providers) ? providers : [], catalog: Array.isArray(catalog) ? catalog : [],
    last: loadLastBinding(), preferNative: defaultRuntime() !== 'claude',
  });
}
