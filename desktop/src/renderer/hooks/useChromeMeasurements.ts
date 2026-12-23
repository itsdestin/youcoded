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
// page twice per visit, so the last real value stays.
const isLaidOut = (node: Element): boolean => node.getClientRects().length > 0;

// `skipped`: a reading was passed over while hidden. The observer stays silent if the node comes back at
// the size it had while hidden, so the next commit that finds it shown reads it.
type Owner<T extends Element> = { node: T; observer: ResizeObserver; skipped: boolean; read: () => void };

function canRead(owner: Owner<Element>): boolean {
  owner.skipped = !isLaidOut(owner.node);
  return !owner.skipped;
}

export function useChromeMeasurements(
  headerRef: RefObject<HTMLDivElement | null>,
  bottomBarRef: RefObject<HTMLDivElement | null>,
  _sessionId: string | null,
  _currentViewMode: string,
) {
  const bottomOwner = useRef<Owner<HTMLElement> | null>(null);
  const topOwner = useRef<Owner<Element> | null>(null);
  // Keep the same-node observer and values across session switches: removing a var on <html>
  // invalidated thousands of transcript nodes. --bottom-chrome-height is .chat-scroll's
  // padding-bottom, so messages scroll behind the frosted bars.
  useEffect(() => {
    const bottom = bottomBarRef.current;
    if (bottomOwner.current?.node === bottom) {
      if (bottomOwner.current?.skipped) bottomOwner.current.read();
      return;
    }
    bottomOwner.current?.observer.disconnect();
    bottomOwner.current = null;
    if (!bottom) return;
    const update = () => {
      const owner = bottomOwner.current;
      // WHY inert: a computer's terminal view shrinks the bar to 0x0, and publishing that restyled the whole page on
      // every chat/terminal switch. What needs zero there takes it from globals.css ("the inert bottom bar").
      if (owner?.node !== bottom || bottom.hasAttribute('inert') || !canRead(owner)) return;
      setRootVar('--bottom-chrome-height', `${Math.ceil(bottom.getBoundingClientRect().height)}px`);
    };
    const observer = new ResizeObserver(update);
    bottomOwner.current = { node: bottom, observer, skipped: false, read: update };
    observer.observe(bottom);
    update();
  });

  // For the artifact drawer and chat padding: height = the header's own; bottom = its bottom y
  // in the window (floating themes add a margin above). Measure .header-bar, not the wrapper,
  // which is 0 tall around an absolute child.
  useEffect(() => {
    const wrapper = headerRef.current;
    const headerBar = wrapper?.querySelector('.header-bar') ?? null;
    if (topOwner.current?.node === headerBar) {
      if (topOwner.current?.skipped) topOwner.current.read();
      return;
    }
    topOwner.current?.observer.disconnect();
    topOwner.current = null;
    if (!headerBar) return;
    const update = () => {
      const owner = topOwner.current;
      if (owner?.node !== headerBar || !canRead(owner)) return;
      const rect = headerBar.getBoundingClientRect();
      setRootVar('--top-chrome-height', `${Math.ceil(rect.height)}px`);
      setRootVar('--top-chrome-bottom', `${Math.ceil(rect.bottom)}px`);
    };
    const observer = new ResizeObserver(update);
    topOwner.current = { node: headerBar, observer, skipped: false, read: update };
    observer.observe(headerBar);
    update();
  });

  useEffect(() => {
    // A theme can move the header without resizing it: watch the body attributes HeaderBar
    // watches.
    const observer = new MutationObserver(() => {
      const owner = topOwner.current;
      if (owner?.node.isConnected) owner.read();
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
