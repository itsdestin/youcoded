import React, { useSyncExternalStore } from 'react';
import { FirstTimeWarning } from './FirstTimeWarning';
import { AgyTermsLink } from './AgyTermsLink';
import { agyNoticeWords } from '../../shared/agy-notice';
import { answerAgyNotice, getAgyNotice, subscribeAgyNotice } from '../state/agy-notice';

// The first-use notice for Antigravity, in the app's own first-time warning. One per window (App, the buddy's chat); state/agy-notice.ts opens it.
export function AgyNoticeDialog() {
  const { asking, plugin } = useSyncExternalStore(subscribeAgyNotice, getAgyNotice);
  return <FirstTimeWarning kind="antigravity" body={[...agyNoticeWords(plugin), <AgyTermsLink key="terms" />]} open={asking} onCancel={() => answerAgyNotice(false)} onContinue={() => answerAgyNotice(true)} />;
}
