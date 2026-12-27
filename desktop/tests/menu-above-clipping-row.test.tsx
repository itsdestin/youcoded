// @vitest-environment jsdom
// An upward menu belongs to a chip in a row that scrolls sideways (the phone's status bar), which clips whatever it holds.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Menu, MenuRadioItem } from '../src/renderer/components/ui';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

afterEach(cleanup);

function Chip({ pick }: { pick: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="row" style={{ overflow: 'hidden' }}>
      <Menu open={open} onOpenChange={setOpen} side="up" label="Devices" trigger={<button onClick={() => setOpen((o) => !o)}>chip</button>}>
        <MenuRadioItem checked onSelect={pick}>Laptop</MenuRadioItem>
      </Menu>
    </div>
  );
}
const openIt = () => { screen.getByRole('button', { name: 'chip' }).focus(); fireEvent.click(screen.getByRole('button', { name: 'chip' })); };

describe('a menu that opens above its chip', () => {
  it('is drawn outside the row, so the row cannot clip it, and a press inside it still chooses', () => {
    const pick = vi.fn();
    render(<Chip pick={pick} />);
    openIt();
    expect(screen.getByTestId('row')).not.toContainElement(screen.getByRole('menu'));
    const item = screen.getByRole('menuitemradio', { name: 'Laptop' });
    fireEvent.mouseDown(item);
    fireEvent.click(item);
    expect(pick).toHaveBeenCalled();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
  it('closes on a press outside, when the row scrolls, and on Escape with focus back on the chip', () => {
    render(<EscCloseProvider><Chip pick={() => {}} /></EscCloseProvider>);
    openIt();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    openIt();
    fireEvent.scroll(screen.getByTestId('row'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    openIt();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'chip' })).toHaveFocus();
  });
});
