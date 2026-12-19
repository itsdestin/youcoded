// @vitest-environment jsdom
// iPhone: no Done bar above the keyboard, so a tap on the conversation (not on a control) must put it away.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import React, { useRef } from 'react';

vi.mock('../src/renderer/android-page', () => ({ phoneOs: () => 'ios', isAndroidAppPage: () => true }));
import { shouldDismissKeyboard, useTapOutsideClosesKeyboard } from '../src/renderer/hooks/use-tap-outside-closes-keyboard';

afterEach(cleanup);

function Chat() {
  const ref = useRef<HTMLDivElement>(null);
  useTapOutsideClosesKeyboard(ref);
  return (<div>
    <div ref={ref} data-testid="chat"><p data-testid="text">hello</p><button data-testid="btn">Copy</button></div>
    <textarea data-testid="box" />
  </div>);
}

describe('tap outside closes the keyboard', () => {
  it('blurs the focused box when the conversation text is tapped', () => {
    const { getByTestId } = render(<Chat />);
    const box = getByTestId('box') as HTMLTextAreaElement; box.focus();
    expect(document.activeElement).toBe(box);
    fireEvent.click(getByTestId('text'));
    expect(document.activeElement).not.toBe(box);
  });
  it('leaves the keyboard up when a button in the conversation is tapped', () => {
    const { getByTestId } = render(<Chat />);
    const box = getByTestId('box') as HTMLTextAreaElement; box.focus();
    fireEvent.click(getByTestId('btn'));
    expect(document.activeElement).toBe(box);
  });
  it('decides by target and selection', () => {
    const p = document.createElement('p'); const ta = document.createElement('textarea'); document.body.append(p, ta);
    expect(shouldDismissKeyboard(p, ta, true)).toBe(true);
    expect(shouldDismissKeyboard(p, ta, false)).toBe(false);
    expect(shouldDismissKeyboard(p, null, true)).toBe(false);
  });
});
