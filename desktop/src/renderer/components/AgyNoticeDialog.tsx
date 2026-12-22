import React, { useSyncExternalStore } from 'react';
import { FirstTimeWarning } from './FirstTimeWarning';
import { AgyTermsLink } from './AgyTermsLink';
import { agyNoticeWords } from '../../shared/agy-notice';
import { answerAgyNotice, getAgyNotice, subscribeAgyNotice } from '../state/agy-notice';

// First-use Antigravity notice (state/agy-notice.ts opens it), one per window. Layer 3: the popup
// behind it is layer 3 and stays open. `className`: the setup page passes its own colours.
export function AgyNoticeDialog({ className }: { className?: string } = {}) {
  const { asking, plugin } = useSyncExternalStore(subscribeAgyNotice, getAgyNotice);
  return <FirstTimeWarning kind="antigravity" layer={3} className={className} body={[...agyNoticeWords(plugin), <AgyTermsLink key="terms" />]} open={asking} onCancel={() => answerAgyNotice(false)} onContinue={() => answerAgyNotice(true)} />;
}
