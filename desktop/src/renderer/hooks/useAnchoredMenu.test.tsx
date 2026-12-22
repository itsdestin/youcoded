// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act, screen } from '@testing-library/react';
import { EscCloseProvider, useDismissTop } from './use-esc-close';
import { useAnchoredMenu } from './useAnchoredMenu';

afterEach(cleanup);

// Android's Back reaches only what is on the Esc stack, so an open menu must be on it.
describe('useAnchoredMenu and the Back button', () => {
  it('Back (useDismissTop) closes an open menu', () => {
    let dismiss: () => void = () => {};
    function Menu() {
      const { open, toggle, anchorRef, menuRef } = useAnchoredMenu<HTMLButtonElement>(200);
      dismiss = useDismissTop();
      return (<><button ref={anchorRef} onClick={toggle}>open</button>{open && <div ref={menuRef} role="menu">items</div>}</>);
    }
    render(<EscCloseProvider><Menu /></EscCloseProvider>);
    fireEvent.click(screen.getByText('open'));
    expect(screen.queryByRole('menu')).not.toBeNull();
    act(() => { dismiss(); });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
