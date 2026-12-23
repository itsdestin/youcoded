// The terminal's right-click menu (TerminalView.tsx). Only in the computer's own window: Electron draws
// none, while a phone or remote browser has its own.
import { useState, type MouseEvent, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { getCapabilities } from '../platform';
import { ContextMenu } from './context-menu/ContextMenu';
import type { MenuEntry } from './context-menu/build-menu';
import { copyTerminalSelection, pasteIntoTerminal } from './terminal-key-handler';

export function useTerminalMenu(terminal: RefObject<Terminal | null>) {
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);

  const onContextMenu = (e: MouseEvent) => {
    const t = terminal.current;
    if (!t || !getCapabilities().nativeWindows) return;
    e.preventDefault();
    const mac = /mac/i.test(navigator.platform);
    setMenu({ x: e.clientX, y: e.clientY, entries: [
      { type: 'item', id: 'copy', label: 'Copy', icon: 'copy', kbd: mac ? '\u2318C' : 'Ctrl+Shift+C', disabled: !t.hasSelection(), run: () => copyTerminalSelection(t) },
      { type: 'item', id: 'paste', label: 'Paste', icon: 'paste', kbd: mac ? '\u2318V' : 'Ctrl+V', run: () => pasteIntoTerminal(t) },
      { type: 'sep' },
      { type: 'item', id: 'select-all', label: 'Select all', icon: 'select-all', run: () => t.selectAll() },
    ] });
  };

  const element = menu && (
    <ContextMenu x={menu.x} y={menu.y} entries={menu.entries} onClose={() => { setMenu(null); terminal.current?.focus(); }} />
  );
  return { onContextMenu, element };
}
