// "Is this the phone app's own bundled page?" The ONE place that knows both addresses (WebViewAssetLoader https origin,
// and file:). The desktop window is also file://, so callers check `window.claude` first.

// The iPhone app answers true too: every caller means "the phone app's own page". Real differences use phoneOs().

import { ANDROID_PAGE_ORIGIN, IOS_PAGE_ORIGIN } from '../shared/android-page-origin';

/** Protocol too: WebKit can report a private scheme's origin as "null". */
function isIosAppPage(): boolean {
  if (typeof location === 'undefined') return false;
  return location.origin === IOS_PAGE_ORIGIN || location.protocol === 'youcoded-app:';
}

export function isAndroidAppPage(): boolean {
  if (typeof location === 'undefined') return false;
  return location.protocol === 'file:' || location.origin === ANDROID_PAGE_ORIGIN || isIosAppPage();
}

/** True in the copy of the Android app that Google Play installed. The app says so in the page's address
 *  (AppWebView.pageUrl), so it holds whichever computer the phone is showing. */
export function isPlayStoreApp(): boolean {
  return phoneOs() === 'android' && new URLSearchParams(location.search).get('store') === 'play';
}

/** For the few real differences only (wording, insets, features). */
export function phoneOs(): 'android' | 'ios' | null {
  if (isIosAppPage()) return 'ios';
  if (typeof location !== 'undefined' && location.origin === ANDROID_PAGE_ORIGIN) return 'android';
  return null;
}
