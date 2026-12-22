// iPhone WebKit sends no `contextmenu` for a finger, so make one after a still half-second hold. Listeners are passive; a
// move or second finger cancels; after a menu opens, the lift's tap is swallowed.
const HOLD_MS = 500;
const SLOP_PX = 10;

export function installLongPressMenus(doc: Document = document): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startX = 0;
  let startY = 0;
  let swallowUntil = 0;

  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };

  const onStart = (e: TouchEvent) => {
    cancel();
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const target = e.target as Element | null;
    if (!target) return;
    startX = touch.clientX;
    startY = touch.clientY;
    timer = setTimeout(() => {
      timer = null;
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX: startX, clientY: startY, button: 2 });
      // False = a listener claimed it: a menu opened.
      const opened = !(target.isConnected ? target : doc.body).dispatchEvent(event);
      if (opened) swallowUntil = Date.now() + 1500;
    }, HOLD_MS);
  };
  const onMove = (e: TouchEvent) => {
    if (!timer) return;
    const touch = e.touches[0];
    if (!touch || e.touches.length !== 1 || Math.abs(touch.clientX - startX) > SLOP_PX || Math.abs(touch.clientY - startY) > SLOP_PX) cancel();
  };
  // Swallow the lift's press/release/click, or the press outside closes the new menu (ContextMenu.tsx).
  const swallow = (e: Event) => {
    if (Date.now() > swallowUntil) return;
    if (e.type === 'click') swallowUntil = 0;
    // A tap inside the menu is a real choice.
    if ((e.target as Element | null)?.closest?.('[role="menu"]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  // On window, added before any menu exists, so it runs first.
  const win = doc.defaultView ?? window;

  doc.addEventListener('touchstart', onStart, { passive: true, capture: true });
  doc.addEventListener('touchmove', onMove, { passive: true, capture: true });
  doc.addEventListener('touchend', cancel, { passive: true, capture: true });
  doc.addEventListener('touchcancel', cancel, { passive: true, capture: true });
  doc.addEventListener('scroll', cancel, { passive: true, capture: true });
  // Named one by one: wheel-scroll-stays-native.test.ts reads each event name.
  win.addEventListener('mousedown', swallow, true);
  win.addEventListener('mouseup', swallow, true);
  win.addEventListener('click', swallow, true);
  return () => {
    cancel();
    doc.removeEventListener('touchstart', onStart, true);
    doc.removeEventListener('touchmove', onMove, true);
    doc.removeEventListener('touchend', cancel, true);
    doc.removeEventListener('touchcancel', cancel, true);
    doc.removeEventListener('scroll', cancel, true);
    win.removeEventListener('mousedown', swallow, true);
    win.removeEventListener('mouseup', swallow, true);
    win.removeEventListener('click', swallow, true);
  };
}
