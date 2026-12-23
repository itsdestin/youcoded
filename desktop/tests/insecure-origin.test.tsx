// @vitest-environment jsdom
// The remote page is served over plain http, where a browser gives a page no navigator.clipboard and no
// crypto.randomUUID. Copy, commenting and taking over a chat must still work there.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import MarkdownContent from '../src/renderer/components/MarkdownContent';
import { newId } from '../src/renderer/utils/new-id';

const realUUID = crypto.randomUUID;
afterEach(() => {
  cleanup();
  Object.defineProperty(crypto, 'randomUUID', { value: realUUID, configurable: true });
});

describe('a page on a plain-http address', () => {
  it('makes distinct version-4 ids without crypto.randomUUID', () => {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    const a = newId();
    const b = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(b).not.toBe(a);
  });

  it('a code block’s Copy button still copies', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const exec = vi.fn(() => true);
    (document as any).execCommand = exec;
    render(<MarkdownContent content={'```js\nconst a = 1;\n```'} />);
    fireEvent.click(await screen.findByRole('button', { name: /copy/i }));
    expect(exec).toHaveBeenCalledWith('copy');
    expect(await screen.findByText(/copied/i)).toBeTruthy();
  });
});
