import type { PagesBridge } from '../../../shared/pages-types';

/** `window.claude.pages`, absent in a window or host without Pages. */
export function pagesBridge(): PagesBridge | undefined {
  return (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
}
