// @vitest-environment jsdom
// A popup takes the keyboard: focus moves in, Tab stays in, and closing gives it back.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Dialog } from '../src/renderer/components/ui/Dialog';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

afterEach(cleanup);

function Page({ auto = false }: { auto?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <EscCloseProvider>
      <button onClick={() => setOpen(true)}>Open it</button>
      <button>Behind</button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Ask" noScreen="test">
        {auto && <input aria-label="Name" autoFocus />}
        <button>Yes</button>
        <button>No</button>
      </Dialog>
    </EscCloseProvider>
  );
}
const tick = () => act(async () => { await Promise.resolve(); });
const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', shiftKey });
const btn = (name: string) => screen.getByRole('button', { name });
const click = (el: Element) => { fireEvent.pointerDown(el); fireEvent.click(el); };

describe('Dialog focus', () => {
  it('moves focus in on open and back to the opener on close', async () => {
    render(<Page />);
    btn('Open it').focus();
    fireEvent.click(btn('Open it'));
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    fireEvent.click(btn('Close Ask'));
    await tick();
    expect(document.activeElement).toBe(btn('Open it'));
  });

  it('keeps Tab and Shift+Tab inside it', () => {
    render(<Page />);
    fireEvent.click(btn('Open it'));
    tab();
    expect(document.activeElement).toBe(btn('Close Ask'));
    tab(true);
    expect(document.activeElement).toBe(btn('No'));
    tab();
    expect(document.activeElement).toBe(btn('Close Ask'));
    btn('Behind').focus();
    tab();
    expect(document.activeElement).toBe(btn('Close Ask'));
  });

  it('leaves a field that focused itself, and still returns to the opener', async () => {
    render(<Page auto />);
    btn('Open it').focus();
    fireEvent.click(btn('Open it'));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }));
    fireEvent.click(btn('Close Ask'));
    await tick();
    expect(document.activeElement).toBe(btn('Open it'));
  });

  // Given back to a clicked button, the focus swallowed the next words typed and Space reopened the popup.
  it('does not hand a mouse user back to the button, whether it is closed by mouse or by Escape', async () => {
    render(<Page />);
    for (const close of [() => click(btn('Close Ask')), () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })]) {
      btn('Open it').focus();
      click(btn('Open it'));
      close();
      await tick();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(document.body);
    }
  });
});
