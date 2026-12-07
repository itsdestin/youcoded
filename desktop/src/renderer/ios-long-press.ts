// ios-long-press.ts — press-and-hold opens the app's menus on an iPhone.
//
// WHY (2026-12-07, Destin on a real iPhone: "our left click/long press menus dont work"): every menu the app opens
// on a right-click (ContextMenuHost and each `onContextMenu`) listens for the browser's `contextmenu` event. A
// computer sends it on a right-click and Android sends it on a long press, but an iPhone's WebKit never sends it for
// a finger at all. So on the iPhone the same event is made here: a finger held still for half a second.
//
// What it is careful about:
//   - Scrolling is never held up: the listeners only watch (passive), per the performance rule for touch listeners.
//   - A finger that moves (a scroll or a drag) or a second finger (a pinch) is not a press-and-hold.
//   - When a menu did open, the tap that follows the lift is swallowed, so holding a button does not also press it.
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
      // dispatchEvent answers false when a listener claimed it (preventDefault): a menu of ours opened.
      const opened = !(target.isConnected ? target : doc.body).dispatchEvent(event);
      if (opened) swallowUntil = Date.now() + 1500;
    }, HOLD_MS);
  };
  const onMove = (e: TouchEvent) => {
    if (!timer) return;
    const touch = e.touches[0];
    if (!touch || e.touches.length !== 1 || Math.abs(touch.clientX - startX) > SLOP_PX || Math.abs(touch.clientY - startY) > SLOP_PX) cancel();
  };
  // What a lifted finger produces after a menu opened (the browser's stand-in mouse press, release and click) must
  // not reach what was under it. WHY the press and release too: the menu closes itself on a mouse press outside
  // it (ContextMenu.tsx), so the lift would shut the menu the hold had just opened.
  const swallow = (e: Event) => {
    if (Date.now() > swallowUntil) return;
    if (e.type === 'click') swallowUntil = 0;
    // Inside the menu that just opened, it is the person choosing an item: let it through.
    if ((e.target as Element | null)?.closest?.('[role="menu"]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  // On the window, and added before any menu exists: window listeners run first, in the order they were added.
  const win = doc.defaultView ?? window;

  doc.addEventListener('touchstart', onStart, { passive: true, capture: true });
  doc.addEventListener('touchmove', onMove, { passive: true, capture: true });
  doc.addEventListener('touchend', cancel, { passive: true, capture: true });
  doc.addEventListener('touchcancel', cancel, { passive: true, capture: true });
  doc.addEventListener('scroll', cancel, { passive: true, capture: true });
  // Named one by one: the scroll guard (wheel-scroll-stays-native.test.ts) must be able to read each event's name.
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
