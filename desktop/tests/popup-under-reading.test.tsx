// @vitest-environment jsdom
// Something that takes Escape but is no popup (a message being read aloud) starts while a popup is open: the popup
// keeps Enter and the keyboard.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EscCloseProvider, useEscClose, useEscCovered } from '../src/renderer/hooks/use-esc-close';
import { Dialog } from '../src/renderer/components/ui/Dialog';

afterEach(cleanup);

function Reading({ on }: { on: boolean }) { useEscClose(on, () => {}, { notPopup: true }); return null; }

describe('a popup under a reading', () => {
  it('still presses its main button on Enter and keeps Tab inside', () => {
    const onEnter = vi.fn();
    const ui = (reading: boolean) => (
      <EscCloseProvider>
        <button>behind</button>
        <Dialog open noScreen="test" title="Popup" onClose={() => {}} onEnter={onEnter}><button>last</button></Dialog>
        <Reading on={reading} />
      </EscCloseProvider>
    );
    const view = render(ui(false));
    view.rerender(ui(true));
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(onEnter).toHaveBeenCalledTimes(1);
    screen.getByText('last').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close Popup' }));
  });

  it('lets Tab go on to the guided tour bubble, and back', () => {
    render(
      <EscCloseProvider>
        <Dialog open noScreen="test" title="Popup" onClose={() => {}}><button>last</button></Dialog>
        <div data-guide-bubble=""><button>Next</button></div>
        <Reading on />
      </EscCloseProvider>,
    );
    screen.getByText('last').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByText('Next'));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close Popup' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('Next'));
  });

  it('does not count as covering an overlay', () => {
    let covered = true;
    function Menu() {
      const isTop = useEscClose(true, () => {});
      covered = useEscCovered(true, isTop);
      return null;
    }
    const view = render(<EscCloseProvider><Menu /><Reading on={false} /></EscCloseProvider>);
    view.rerender(<EscCloseProvider><Menu /><Reading on /></EscCloseProvider>);
    expect(covered).toBe(false);
  });
});
