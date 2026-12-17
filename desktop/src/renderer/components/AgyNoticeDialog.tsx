import React, { useSyncExternalStore } from 'react';
import { FirstTimeWarning } from './FirstTimeWarning';
import { AgyTermsLink } from './AgyTermsLink';
import { agyNoticeWords } from '../../shared/agy-notice';
import { answerAgyNotice, getAgyNotice, subscribeAgyNotice } from '../state/agy-notice';

// The first-use notice for Antigravity, in the app's own first-time warning. One on screen per window (App, the setup screen App shows instead of
// itself, the buddy's chat); state/agy-notice.ts opens it.
// WHY layer 3: the form behind Create a page, Build a theme and Ask Your Assistant is itself a layer-3 popup and stays open while this asks. One
// layer lower, the notice lay behind it, and the person was left with a form whose buttons were all off.
// `className`: the setup page passes its own colours (brand-tokens), since the popup is drawn outside that page.
export function AgyNoticeDialog({ className }: { className?: string } = {}) {
  const { asking, plugin } = useSyncExternalStore(subscribeAgyNotice, getAgyNotice);
  return <FirstTimeWarning kind="antigravity" layer={3} className={className} body={[...agyNoticeWords(plugin), <AgyTermsLink key="terms" />]} open={asking} onCancel={() => answerAgyNotice(false)} onContinue={() => answerAgyNotice(true)} />;
}
