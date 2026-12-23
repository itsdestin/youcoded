// The one answer to "are Pages offered here?" for every entry point. Office has its own check
// (use-pages.ts).
import { getCapabilities } from '../../platform';

export function pagesOffered(): boolean {
  return getCapabilities().pages;
}
