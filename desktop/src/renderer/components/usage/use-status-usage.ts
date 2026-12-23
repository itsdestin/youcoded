// What the status bar's usage and cost chips do. On the computer they open the Usage window on this chat's account
// (design 2026-09-29); a phone or browser has no window, so its chips keep going where they always did.
import { useCallback, useState } from 'react';
import { useScreenOpen } from '../../shoot-mode';
import { announceFailed } from '../../utils/announce';
import type { SessionRuntime } from '../../state/status-widgets';
import type { UsageProviderId } from '../../../shared/usage-types';
import { usageSupported } from './usage-live';
import type { UsagePopupTarget } from './UsagePopup';

export function useStatusUsage(runtime: SessionRuntime, usagePlan: 'claude' | 'chatgpt' | 'antigravity' | undefined, modelProviderType: string | null | undefined) {
  const [shown, setShown] = useState<UsagePopupTarget | null>(null);
  const close = useCallback(() => setShown(null), []);
  // photo-only build: the window on each kind of account.
  useScreenOpen('chat/usage', (sub) => {
    setShown(sub === 'chatgpt' || sub === 'openrouter'
      ? { initial: sub, screen: `chat/usage/${sub}` }
      : sub === '24h' ? { initial: 'claude-code', initialRange: '24h', screen: 'chat/usage/24h' }
        : { initial: 'claude-code', screen: 'chat/usage' });
  }, ['chatgpt', 'openrouter', '24h']);

  const here = usageSupported();
  const account: UsageProviderId = runtime === 'antigravity' || usagePlan === 'antigravity' ? 'antigravity'
    : usagePlan === 'chatgpt' ? 'chatgpt'
    : runtime === 'claude' ? 'claude-code'
    : modelProviderType === 'openrouter' ? 'openrouter'
    : modelProviderType === 'local-engine' ? 'local' : 'api';
  const planWindows = usagePlan === 'chatgpt' || usagePlan === 'antigravity';
  // Without the window: the Claude account page, or the Cloud providers page whose card shows the plan.
  const openUsage = () => here
    ? setShown({ initial: account, screen: 'chat/usage' })
    : planWindows
      ? window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'))
      : void Promise.resolve(window.claude.shell.openExternal('https://claude.ai/settings/usage')).catch((e) => announceFailed('open the browser', e));
  const planName = usagePlan === 'antigravity' ? 'Antigravity' : usagePlan === 'chatgpt' ? 'ChatGPT' : 'Claude';
  const usageTitle = here ? `Your ${planName} plan — click for usage`
    : planWindows ? `Your ${planName} plan — click to open Model Providers` : 'View usage on claude.ai';

  // The cost figure is a button where it opens the window, otherwise the plain figure it has always been.
  const costChip = {
    ...(here ? { type: 'button' as const, onClick: openUsage } : {}),
    className: `flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-panel border border-edge-dim${here ? ' cursor-pointer hover:bg-inset transition-colors' : ''}`,
  };
  return {
    planWindows, openUsage, usageTitle, CostChip: (here ? 'button' : 'span') as 'button' | 'span', costChip,
    popup: { open: !!shown, onClose: close, ...shown },
  };
}
