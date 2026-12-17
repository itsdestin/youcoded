import React from 'react';
import { AGY_TERMS_PAGE } from '../../shared/agy-notice';
import { openExternalUrl } from './DeliverablesCard';

/** Google's terms, beside the words of the first-use notice wherever they are shown. Opens in the browser of the screen it is pressed on. */
export function AgyTermsLink() {
  return <button type="button" className="text-accent underline link-control" onClick={() => openExternalUrl(AGY_TERMS_PAGE)}>Google's terms</button>;
}
