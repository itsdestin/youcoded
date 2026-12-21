// pages-offered.ts — THE one answer to "are Pages offered on this device?" for every Pages button, tab and menu row.
// WHY one helper (Destin, 2026-12-13: hide Pages on the iPhone for the first App Store version, bring them back
// later, card #90): each way into Pages asks here, so bringing them back is the capability flipping, nothing else.
// Office opens through the same page screen and is NOT covered: it has its own checks (use-pages.ts).
import { getCapabilities } from '../../platform';

export function pagesOffered(): boolean {
  return getCapabilities().pages;
}
