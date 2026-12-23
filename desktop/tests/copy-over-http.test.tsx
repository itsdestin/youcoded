// @vitest-environment jsdom
// A phone browser reaches the computer over plain http, where navigator.clipboard does not exist. Copy on a
// code block must fall back, and say "Copied!" only when something was copied.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';
import MarkdownContent from '../src/renderer/components/MarkdownContent';
vi.mock('../src/renderer/utils/announce', async (real) => ({ ...(await real<any>()), announceFailed: vi.fn() }));
import { announceFailed } from '../src/renderer/utils/announce';

beforeEach(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }); });
afterEach(() => { cleanup(); vi.mocked(announceFailed).mockClear(); });

const press = async (ok: boolean) => {
  const exec = vi.fn(() => ok);
  (document as any).execCommand = exec;
  render(<MarkdownContent content={'```\nnpm test\n```'} sessionId="s" />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); });
  return exec;
};

describe('code block Copy without the clipboard API', () => {
  it('copies through the fallback and says so', async () => {
    expect(await press(true)).toHaveBeenCalledWith('copy');
    expect(screen.getByRole('button', { name: 'Copied!' })).toBeTruthy();
    expect(announceFailed).not.toHaveBeenCalled();
  });
  it('a refused copy says it failed, never "Copied!"', async () => {
    await press(false);
    expect(screen.queryByRole('button', { name: 'Copied!' })).toBeNull();
    expect(announceFailed).toHaveBeenCalledWith('copy');
  });
});
