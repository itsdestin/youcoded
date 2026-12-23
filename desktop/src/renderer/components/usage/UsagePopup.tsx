// The Usage window: what clicking a usage or cost chip opens (design 2026-09-29, R1). The website each chip used
// to jump to is a button inside it.
import { memo } from 'react';
import { Dialog } from '../ui';
import type { UsageProviderId } from '../../../shared/usage-types';
import type { UsageRange } from './usage-format';
import { UsageView } from './UsageView';

export interface UsagePopupTarget {
  initial?: UsageProviderId;
  initialRange?: UsageRange;
  /** The photo-only build's name for what is showing (`chat/usage/chatgpt`…). */
  screen?: string;
}

// WHY memo: the status bar redraws while a reply streams; an open window must not redraw with it.
export const UsagePopup = memo(function UsagePopup({ open, onClose, initial, initialRange, screen = 'chat/usage' }:
  UsagePopupTarget & { open: boolean; onClose: () => void }) {
  // WHY nothing while closed: the status bar keeps this mounted, and a closed window must do no work.
  if (!open) return null;
  return (
    <Dialog open onClose={onClose} title="Usage" size="panel" screen={screen}>
      <UsageView
        key={`${initial ?? ''}-${initialRange ?? ''}`}
        initial={initial}
        initialRange={initialRange}
        onManage={() => {
          onClose();
          window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'));
        }}
      />
    </Dialog>
  );
});
