// @vitest-environment jsdom
// The "Add provider" form on Settings > Assistant > Cloud providers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ProvidersSection from '../src/renderer/components/ProvidersSection';

const own = { id: 'p-openai', type: 'openai', label: 'My key', ready: true, builtIn: false, enabled: true, hasKey: true };
const scrolled: Array<{ text: string | null; options: unknown }> = [];
beforeEach(() => {
  scrolled.length = 0;
  (Element.prototype as any).scrollIntoView = function (this: Element, options: unknown) { if (this.tagName !== 'BUTTON') scrolled.push({ text: this.textContent, options }); };
  (window as any).claude = {
    native: { supported: true },
    providers: { list: async () => [own], catalog: async () => [], upsert: vi.fn(), remove: vi.fn(), setKey: vi.fn(), test: vi.fn() },
    models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
    engine: { status: async () => null, onInstallProgress: () => () => {}, onStatusChanged: () => () => {} },
    on: {}, off: () => {}, shell: { openExternal: () => {} },
  };
});
afterEach(() => { cleanup(); delete (Element.prototype as any).scrollIntoView; });

describe('adding a provider', () => {
  it('picking a service brings the fields and buttons it adds into view, down to the last row', async () => {
    render(<ProvidersSection embedded="cloud" />);
    fireEvent.click(await screen.findByRole('button', { name: /Add provider/ }));
    const box = screen.getByRole('combobox', { name: 'Provider' });
    fireEvent.change(box, { target: { value: 'anthropic' } });
    scrolled.length = 0; // the open list scrolls its own rows
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByLabelText('API key');
    await waitFor(() => expect(scrolled).toEqual([{ text: 'CancelAdd provider', options: { block: 'nearest', behavior: 'smooth' } }]));
  });

  it('opening a saved provider to edit it moves nothing', async () => {
    render(<ProvidersSection embedded="cloud" />);
    fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    await screen.findByLabelText(/API key/);
    expect(scrolled).toEqual([]);
  });
});

describe('editing a provider onto another service', () => {
  it('asks for that service\'s key instead of offering to keep the old one', async () => {
    render(<ProvidersSection embedded="cloud" />);
    fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    expect(screen.getByPlaceholderText('Leave empty to keep the saved key')).toBeInTheDocument();
    const box = screen.getByRole('combobox', { name: 'Provider' });
    fireEvent.change(box, { target: { value: 'anthropic' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByPlaceholderText('Paste API key')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Paste your API key.')).toBeInTheDocument();
    expect((window as any).claude.providers.upsert).not.toHaveBeenCalled();
  });
});

describe('a provider whose check failed', () => {
  it('keeps Remove, so a wrong key or dead server can be taken off the list', async () => {
    const bad = { ...own, health: { verdict: 'rejected' } };
    (window as any).claude.providers.list = async () => [bad];
    render(<ProvidersSection embedded="cloud" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(screen.getByText(/Remove My key\?/)).toBeInTheDocument();
  });
});
