// @vitest-environment jsdom
// The admin password card: Enter submits, and a new ask (new requestId) resets the field and show/hide
// even when triesLeft is the same.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import '@testing-library/jest-dom/vitest';
import { AdminPasswordPrompt } from '../src/renderer/components/permissions/AdminPasswordPrompt';
import type { PasswordAsk } from '../src/shared/types';

afterEach(cleanup);

function ask(over: Partial<PasswordAsk> = {}): PasswordAsk {
  return { requestId: 'req-1', command: 'apt update', ...over };
}

describe('AdminPasswordPrompt — Enter submits like Confirm', () => {
  it('fires onSubmit exactly once when Enter is pressed in a non-empty field', () => {
    const onSubmit = vi.fn();
    render(<AdminPasswordPrompt ask={ask()} onSubmit={onSubmit} />);
    const field = screen.getByLabelText('Your computer password');
    fireEvent.change(field, { target: { value: 'sekrit' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('sekrit');
  });

  it('does nothing on Enter while the field is empty — same guard as Confirm', () => {
    const onSubmit = vi.fn();
    render(<AdminPasswordPrompt ask={ask()} onSubmit={onSubmit} />);
    const field = screen.getByLabelText('Your computer password');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Shift+Enter does not submit (leaves room for the same convention as every other field)', () => {
    const onSubmit = vi.fn();
    render(<AdminPasswordPrompt ask={ask()} onSubmit={onSubmit} />);
    const field = screen.getByLabelText('Your computer password');
    fireEvent.change(field, { target: { value: 'sekrit' } });
    fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clicking Confirm still works identically (both paths call the same submit)', () => {
    const onSubmit = vi.fn();
    render(<AdminPasswordPrompt ask={ask()} onSubmit={onSubmit} />);
    const field = screen.getByLabelText('Your computer password');
    fireEvent.change(field, { target: { value: 'sekrit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('sekrit');
  });
});

describe('AdminPasswordPrompt — a password that could not be sent', () => {
  it('gives the field back and says so, without keeping or resending the password', async () => {
    const said: string[] = [];
    const off = (e: Event) => said.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener(APP_NOTICE_EVENT, off);
    const onSubmit = vi.fn().mockRejectedValue(new Error('connection lost'));
    render(<AdminPasswordPrompt ask={ask()} onSubmit={onSubmit} />);
    const field = screen.getByLabelText('Your computer password') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'sekrit' } });
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
    expect(field).toBeEnabled();
    expect(field.value).toBe('');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(said).toEqual(["Couldn't send the password."]);
    window.removeEventListener(APP_NOTICE_EVENT, off);
  });
});

describe('AdminPasswordPrompt — the field resets for a genuinely new ask (F4)', () => {
  it('clears the typed value and hides the eye toggle when requestId changes, even at the SAME triesLeft', () => {
    const { rerender } = render(<AdminPasswordPrompt ask={ask({ requestId: 'req-1', triesLeft: undefined })} />);
    const field = () => screen.getByLabelText('Your computer password') as HTMLInputElement;
    fireEvent.change(field(), { target: { value: 'typed-for-first-ask' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(field().value).toBe('typed-for-first-ask');
    expect(field().type).toBe('text'); // shown

    // A DIFFERENT ask (new requestId) arrives with the SAME triesLeft
    // (undefined) — the old dependency array would not have re-run the
    // clearing effect for this transition at all.
    rerender(<AdminPasswordPrompt ask={ask({ requestId: 'req-2', triesLeft: undefined })} />);

    expect(field().value).toBe('');
    expect(field().type).toBe('password'); // eye reset to hidden
  });

  it('still clears on the existing triesLeft-changes-within-the-same-ask path (unchanged behaviour)', () => {
    const { rerender } = render(<AdminPasswordPrompt ask={ask({ requestId: 'req-1', triesLeft: undefined })} />);
    const field = () => screen.getByLabelText('Your computer password') as HTMLInputElement;
    fireEvent.change(field(), { target: { value: 'wrong-try' } });

    rerender(<AdminPasswordPrompt ask={ask({ requestId: 'req-1', triesLeft: 2 })} />);

    expect(field().value).toBe('');
  });
});
