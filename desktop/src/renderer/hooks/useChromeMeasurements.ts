import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

// Publishes --bottom-chrome-height / --top-chrome-height / --top-chrome-bottom. Nodes are
// checked after every commit (a view change can replace them). Call before AppInner's early
// returns. Identical writes are skipped: a var on <html> restyles the whole page.
function setRootVar(name: string, value: string): void {
  const style = document.documentElement.style;
  if (style.getPropertyValue(name) === value) return;
  style.setProperty(name, value);
}

// Inside a `hidden` column (Marketplace, Library) every rect reads 0. Writing that restyled the whole
// page twice per visit, so the last real value stays. A zero-size node that is laid out (terminal
// view) still has a client rect and still publishes 0px.
const isLaidOut = (node: Element): boolean => node.getClientRects().length > 0;

export function useChromeMeasurements(
  headerRef: RefObject<HTMLDivElement | null>,
  bottomBarRef: RefObject<HTMLDivElement | null>,
  _sessionId: string | null,
  _currentViewMode: string,
) {
  const bottomOwner = useRef<{ node: HTMLElement; observer: ResizeObserver } | null>(null);
  const topOwner = useRef<{ node: Element; observer: ResizeObserver } | null>(null);
  // Keep the same-node observer and values across session switches: removing a var on <html>
  // invalidated thousands of transcript nodes. --bottom-chrome-height is .chat-scroll's
  // padding-bottom, so messages scroll behind the frosted bars.
  useEffect(() => {
    const bottom = bottomBarRef.current;
    if (bottomOwner.current?.node === bottom) return;
    bottomOwner.current?.observer.disconnect();
    bottomOwner.current = null;
    if (!bottom) return;
    const update = () => {
      if (bottomOwner.current?.node !== bottom || !isLaidOut(bottom)) return;
      setRootVar('--bottom-chrome-height', `${Math.ceil(bottom.getBoundingClientRect().height)}px`);
    };
    const observer = new ResizeObserver(update);
    bottomOwner.current = { node: bottom, observer };
    observer.observe(bottom);
    update();
  });

  // For the artifact drawer and chat padding: height = the header's own; bottom = its bottom y
  // in the window (floating themes add a margin above). Measure .header-bar, not the wrapper,
  // which is 0 tall around an absolute child.
  useEffect(() => {
    const wrapper = headerRef.current;
    const headerBar = wrapper?.querySelector('.header-bar') ?? null;
    if (topOwner.current?.node === headerBar) return;
    topOwner.current?.observer.disconnect();
    topOwner.current = null;
    if (!headerBar) return;
    const update = () => {
      if (topOwner.current?.node !== headerBar || !isLaidOut(headerBar)) return;
      const rect = headerBar.getBoundingClientRect();
      setRootVar('--top-chrome-height', `${Math.ceil(rect.height)}px`);
      setRootVar('--top-chrome-bottom', `${Math.ceil(rect.bottom)}px`);
    };
    const observer = new ResizeObserver(update);
    topOwner.current = { node: headerBar, observer };
    observer.observe(headerBar);
    update();
  });

  useEffect(() => {
    // A theme can move the header without resizing it: watch the body attributes HeaderBar
    // watches.
    const observer = new MutationObserver(() => {
      const owner = topOwner.current;
      if (!owner?.node.isConnected || !isLaidOut(owner.node)) return;
      const rect = owner.node.getBoundingClientRect();
      setRootVar('--top-chrome-height', `${Math.ceil(rect.height)}px`);
      setRootVar('--top-chrome-bottom', `${Math.ceil(rect.bottom)}px`);
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-chrome-style', 'data-header-style'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => {
    // We own these vars only while the measured chrome is mounted.
    bottomOwner.current?.observer.disconnect();
    topOwner.current?.observer.disconnect();
    bottomOwner.current = null;
    topOwner.current = null;
    for (const name of ['--bottom-chrome-height', '--top-chrome-height', '--top-chrome-bottom']) {
      document.documentElement.style.removeProperty(name);
    }
  }, []);

}
