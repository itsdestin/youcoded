// @vitest-environment jsdom
/** The photo-only driver opens a window, then the one on top of it: Escape must meet them in that order. */
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';

vi.stubGlobal('__SHOOT__', true);
const { installScreenDriver, useScreenOpen } = await import('../src/renderer/shoot-mode');

function Popup({ onClose }: { onClose: () => void }) {
  useEscClose(true, onClose);
  return <p>popup</p>;
}
function Row() {
  const [open, setOpen] = useState(false);
  useScreenOpen('panel/popup', () => setOpen(true));
  return open ? createPortal(<Popup onClose={() => setOpen(false)} />, document.body) : null;
}
function Panel() {
  const [open, setOpen] = useState(false);
  useScreenOpen('panel', () => setOpen(true));
  useEscClose(open, () => setOpen(false));
  return <div><Row />{open && <p>panel</p>}</div>;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('puts the later window on top even when frames pass before React draws the first', async () => {
  // A busy computer: frames go by without React getting a turn.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queueMicrotask(() => cb(0)); return 0; });
  render(<EscCloseProvider><Panel /></EscCloseProvider>);
  installScreenDriver([{ name: 'panel' }, { name: 'panel/popup' }]);
  await act(async () => { await (window as any).__youcodedScreens.open('panel/popup'); });
  expect(screen.getByText('popup')).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByText('popup')).toBeNull();
  expect(screen.getByText('panel')).toBeTruthy();
});
