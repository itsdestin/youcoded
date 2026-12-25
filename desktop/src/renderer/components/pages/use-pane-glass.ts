// Is the page pane glass right now? Watches only while `active`.
import { useEffect, useState } from 'react';
import { paneIsGlass } from './page-theme';
import { PAGES_SOLID_ATTR } from '../../themes/look-overrides';

export function usePaneGlass(active: boolean): boolean {
  const [glass, setGlass] = useState(() => paneIsGlass());
  useEffect(() => {
    if (!active) return;
    const check = () => setGlass(paneIsGlass()); // bails out when unchanged
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-wallpaper', PAGES_SOLID_ATTR] });
    mo.observe(document.body, { attributes: true, attributeFilter: ['data-chrome-style'] });
    return () => mo.disconnect();
  }, [active]);
  return glass;
}
