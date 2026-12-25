import { useEffect, useState } from 'react';
import { buildContextMenu, type MenuEntry } from './build-menu';
import { ContextMenu } from './ContextMenu';
import { TouchSelectionHandles } from './TouchSelectionHandles';
import { useTouchSelection } from './use-touch-selection';
import type { KeepClear } from './place-menu';
import { holdKind, lastPressWasTouch } from '../../touch-press';
import { useScreenOpen } from '../../shoot-mode';

// The app-wide right-click host, mounted once: asks build-menu what applies to the target and
// suppresses the default menu only when there is something to offer.

type MenuState = { x: number; y: number; entries: MenuEntry[]; screen?: string; anchor?: Node; clear?: KeepClear };

export function ContextMenuHost() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const touch = useTouchSelection(setMenu);
  const { hold, end } = touch;

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (lastPressWasTouch()) {
        const kind = holdKind(target);
        if (kind === 'field') return;
        if (kind === 'words' && hold(target, e.clientX, e.clientY)) { e.preventDefault(); return; }
        // Android has already selected a word under the finger; a menu for the whole thing must not act on it.
        window.getSelection()?.removeAllRanges();
        end();
      }
      const entries = buildContextMenu(target);
      if (!entries) return; // not our surface — leave the default behavior alone
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, entries, anchor: target });
    };
    document.addEventListener('contextmenu', onContextMenu, true);
    return () => document.removeEventListener('contextmenu', onContextMenu, true);
  }, [hold, end]);

  // Photo-only build: `shoot` opens the menu of the first VISIBLE element of a kind.
  const openOn = (selector: string, screen: string, expand = false) => {
    // The last one inside the window: the chat sits scrolled to its end.
    const onScreen = (e: HTMLElement) => { const r = e.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < innerHeight && getComputedStyle(e).visibility !== 'hidden'; };
    const el = [...document.querySelectorAll<HTMLElement>(selector)].filter(onScreen).pop();
    const entries = el ? buildContextMenu(el) : null;
    if (!el || !entries) {
      // Code and file links are inside collapsed tool output (Ctrl+O expands) and a web picture
      // waits behind Show (ChatImage): reveal them, and `shoot` opens again once drawn.
      if (screen === 'chat/menu/image') [...document.querySelectorAll<HTMLButtonElement>('.chat-scroll button')].find((b) => /Image from/.test(b.textContent ?? ''))?.click();
      if (expand) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true, bubbles: true }));
      return;
    }
    const r = el.getBoundingClientRect();
    setMenu({ x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(20, r.height / 2), entries, screen, anchor: el });
  };
  useScreenOpen('chat/menu/assistant', () => openOn('.assistant-bubble', 'chat/menu/assistant'));
  useScreenOpen('chat/menu/user', () => openOn('.user-bubble', 'chat/menu/user'));
  useScreenOpen('chat/menu/composer', () => openOn('.input-bar-textarea', 'chat/menu/composer'));
  useScreenOpen('chat/menu/code', () => openOn('.chat-scroll pre', 'chat/menu/code', true));
  useScreenOpen('chat/menu/image', () => openOn('.chat-scroll img', 'chat/menu/image'));
  useScreenOpen('chat/menu/made-picture', () => openOn('.chat-scroll img[data-media-id]', 'chat/menu/made-picture'));
  useScreenOpen('chat/menu/file', () => openOn('.chat-scroll [data-file-path]', 'chat/menu/file', true));

  return (
    <>
      {touch.range && <TouchSelectionHandles range={touch.range} onDragStart={touch.dragStart} onDragEnd={touch.dragEnd} />}
      {menu && <ContextMenu x={menu.x} y={menu.y} entries={menu.entries} screen={menu.screen} anchor={menu.anchor} clear={menu.clear} onClose={() => setMenu(null)} />}
    </>
  );
}
