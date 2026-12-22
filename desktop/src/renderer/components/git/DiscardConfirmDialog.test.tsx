// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { DiscardConfirmDialog } from './DiscardConfirmDialog';
import { EscCloseProvider, useEscClose } from '../../hooks/use-esc-close';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

// The dialog is on the useEscClose LIFO stack, so it needs the provider to receive ESC.
function renderDialog(props: Partial<React.ComponentProps<typeof DiscardConfirmDialog>> = {}) {
  const onConfirm = props.onConfirm ?? vi.fn();
  const onCancel = props.onCancel ?? vi.fn();
  const utils = render(
    <EscCloseProvider>
      <DiscardConfirmDialog
        fileName="f.ts"
        willTrash={false}
        onConfirm={onConfirm}
        onCancel={onCancel}
        {...props}
      />
    </EscCloseProvider>,
  );
  return { ...utils, onConfirm, onCancel };
}

function pressEsc() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

describe('DiscardConfirmDialog', () => {
  it('tracked copy states exactly what is restored and confirm fires', () => {
    const onConfirm = vi.fn();
    renderDialog({ onConfirm });
    expect(screen.getByText(/Restore “f.ts” to its last committed state\?/)).toBeInTheDocument();
    expect(screen.getByText(/uncommitted edits to this file will be lost/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Revert changes' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('never-committed copy says trash, not restore', () => {
    renderDialog({ fileName: 'new.ts', willTrash: true });
    expect(screen.getByText(/Move “new.ts” to the system trash\?/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move to trash' })).toBeInTheDocument();
  });

  it('cancel and Escape both close without confirming', () => {
    const { onConfirm, onCancel } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    pressEsc();
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // A dialog-local capture-phase stopPropagation() does not stop EscCloseProvider's window listener, so
  // Escape would also close the git review underneath. A registered consumer stands in for the drawer.
  it('does not let an underlying useEscClose consumer fire — the dialog is top of stack', () => {
    const onCancel = vi.fn();
    const underlyingClose = vi.fn(); // stands in for SessionDrawer's handleBack
    function UnderlyingConsumer() {
      useEscClose(true, underlyingClose);
      return null;
    }
    render(
      <EscCloseProvider>
        <UnderlyingConsumer />
        <DiscardConfirmDialog fileName="f.ts" willTrash={false} onConfirm={() => {}} onCancel={onCancel} />
      </EscCloseProvider>,
    );
    pressEsc();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(underlyingClose).not.toHaveBeenCalled();
  });
});
