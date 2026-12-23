// @vitest-environment jsdom
// Cancel while a typed key is still being checked must not save it afterwards, over a working one.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { OpenRouterBlock, SearchProvidersBlock } from '../src/renderer/components/ModelProviderBlocks';

afterEach(() => { cleanup(); delete (window as any).claude; });

/** A check that answers only when told to. */
function held() {
  let answer!: (v: unknown) => void;
  const fn = vi.fn((_id: string, _key?: string) => new Promise((r) => { answer = r; }));
  return { fn, answer: (v: unknown) => act(async () => { answer(v); }) };
}

describe('Cancel during a key check', () => {
  it('keeps the OpenRouter key that was there', async () => {
    const check = held();
    const setKey = vi.fn(async () => {});
    const row = { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, hasKey: true, ready: true, health: { verdict: 'rejected' } };
    (window as any).claude = {
      capabilities: { openExternal: true }, native: { supported: false }, shell: { openExternal: vi.fn() },
      providers: { list: async () => [row], setKey, test: (id: string, key?: string) => (key ? check.fn(id, key) : Promise.resolve({ ok: false })) },
    };
    render(<OpenRouterBlock />);
    await screen.findByText("OpenRouter didn't accept this key.");
    fireEvent.click(screen.getByRole('button', { name: 'Replace key' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-or-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await check.answer({ ok: true, verdict: 'verified' });
    expect(setKey).not.toHaveBeenCalled();
  });

  it('saves no web search key', async () => {
    const check = held();
    const setKey = vi.fn(async () => {});
    (window as any).claude = { search: { list: async () => [{ id: 'tavily', label: 'Tavily', hasKey: false }], test: check.fn, setKey } };
    render(<SearchProvidersBlock />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add key' }));
    fireEvent.change(screen.getByLabelText('Tavily API key'), { target: { value: 'tvly-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // Nothing stays greyed out behind the abandoned check.
    expect(screen.getByRole('button', { name: 'Add key' })).toBeEnabled();
    await check.answer({ ok: true, message: 'ok' });
    expect(setKey).not.toHaveBeenCalled();
  });
});
