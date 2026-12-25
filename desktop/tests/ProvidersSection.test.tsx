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

async function openCustomForm(address: string, key = '') {
  render(<ProvidersSection embedded="cloud" />);
  fireEvent.click(await screen.findByRole('button', { name: /Add provider/ }));
  const box = screen.getByRole('combobox', { name: 'Provider' });
  fireEvent.change(box, { target: { value: 'another' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  fireEvent.change(await screen.findByLabelText('Address'), { target: { value: address } });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Mine' } });
  if (key) fireEvent.change(screen.getByLabelText(/API key/), { target: { value: key } });
}
const submitAdd = () => fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
const bridge = () => (window as any).claude.providers;

describe('what Add provider saves', () => {
  beforeEach(() => {
    bridge().upsert.mockResolvedValue('new-id');
    bridge().test.mockResolvedValue({ ok: true, message: 'Connected.' });
  });

  it.each([
    ['localhost:11434/v1', 'http://localhost:11434/v1'],
    ['192.168.1.20:8080/v1', 'http://192.168.1.20:8080/v1'],
    ['api.example.com/v1', 'https://api.example.com/v1'],
    ['http://api.example.com/v1', 'http://api.example.com/v1'],
  ])('an address typed as %s is saved as %s', async (typed, saved) => {
    await openCustomForm(typed);
    submitAdd();
    await waitFor(() => expect(bridge().upsert).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: saved })));
  });

  it('adds /v1 to a bare address when only that answers', async () => {
    const saved: string[] = [];
    bridge().upsert.mockImplementation(async (c: { baseUrl: string }) => { saved.push(c.baseUrl); return 'new-id'; });
    bridge().test.mockImplementation(async () => (saved.at(-1)!.endsWith('/v1')
      ? { ok: true, message: 'Connected.' } : { ok: false, message: 'Mine returned no model list (HTTP 404). Check the address.' }));
    await openCustomForm('localhost:11434');
    submitAdd();
    await waitFor(() => expect(bridge().test).toHaveBeenCalledTimes(2));
    expect(saved).toEqual(['http://localhost:11434', 'http://localhost:11434/v1']);
  });

  it('keeps a bare address as typed when /v1 answers no better', async () => {
    bridge().test.mockResolvedValue({ ok: false, message: "Couldn't reach Mine." });
    await openCustomForm('localhost:11434/');
    submitAdd();
    await waitFor(() => expect(bridge().upsert).toHaveBeenCalledTimes(3));
    expect(bridge().upsert.mock.calls.at(-1)![0].baseUrl).toBe('http://localhost:11434/');
  });

  it('refuses something that is not a web address, in words', async () => {
    await openCustomForm('my server');
    submitAdd();
    expect(await screen.findByText(/That is not a web address/)).toBeInTheDocument();
    expect(bridge().upsert).not.toHaveBeenCalled();
  });

  it('leaves no half-made provider when its key cannot be saved', async () => {
    bridge().setKey.mockRejectedValue(new Error('The keychain is locked.'));
    await openCustomForm('api.example.com/v1', 'sk-1');
    submitAdd();
    expect(await screen.findByText('The keychain is locked.')).toBeInTheDocument();
    expect(bridge().remove).toHaveBeenCalledWith('new-id');
  });

  it('cannot be closed while it is saving', async () => {
    bridge().upsert.mockReturnValue(new Promise(() => {}));
    await openCustomForm('api.example.com/v1');
    submitAdd();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Close Add provider' })).toBeDisabled();
  });
});

describe('editing a saved provider with a new key', () => {
  it('keeps the working key when the new one is refused', async () => {
    render(<ProvidersSection embedded="cloud" />);
    const claude = bridge();
    claude.test = vi.fn(async () => ({ ok: false, verdict: 'rejected', message: 'The API key was rejected — check it and try again.' }));
    fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-half' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The API key was rejected — check it and try again.')).toBeInTheDocument();
    expect(claude.test).toHaveBeenCalledWith('p-openai', 'sk-half');
    expect(claude.setKey).not.toHaveBeenCalled();
    expect(claude.upsert).not.toHaveBeenCalled();
  });

  it('saves a new key that could not be checked', async () => {
    render(<ProvidersSection embedded="cloud" />);
    const claude = bridge();
    claude.upsert = vi.fn(async () => 'p-openai');
    claude.test = vi.fn(async () => ({ ok: false, verdict: 'unchecked', message: "Couldn't reach My key." }));
    fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(claude.setKey).toHaveBeenCalledWith('p-openai', 'sk-new'));
  });

  // A 403 or a busy server gives no verdict, and a key that was not accepted must not replace one that works.
  it('keeps the working key when the check fails without a verdict', async () => {
    render(<ProvidersSection embedded="cloud" />);
    const claude = bridge();
    claude.test = vi.fn(async () => ({ ok: false, message: 'OpenAI refused the check (HTTP 403).' }));
    fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-other' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('OpenAI refused the check (HTTP 403).')).toBeInTheDocument();
    expect(claude.setKey).not.toHaveBeenCalled();
    expect(claude.upsert).not.toHaveBeenCalled();
  });
});

describe('a saved server that needs no key', () => {
  const ollama = { id: 'p-ollama', type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', ready: true, builtIn: false, enabled: true, hasKey: false };
  const show = async (answer: { ok: boolean; message: string }) => {
    let done!: (v: unknown) => void;
    bridge().list = async () => [ollama];
    bridge().test = vi.fn(() => new Promise((r) => { done = r; }));
    render(<ProvidersSection embedded="local" />);
    await screen.findByText(/Ollama/);
    expect(screen.queryByText('Connected')).not.toBeInTheDocument();
    // The row is drawn before the check is asked for; answering too early found nothing to answer.
    await waitFor(() => expect(bridge().test).toHaveBeenCalled());
    done(answer);
  };

  it('does not read Connected when it is not running', async () => {
    await show({ ok: false, message: "Couldn't reach Ollama. Check that it is running and the address is right." });
    expect(await screen.findByText(/Check that it is running/)).toBeInTheDocument();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
  });

  it('reads Connected once it answers', async () => {
    await show({ ok: true, message: 'Connected.' });
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(bridge().test).toHaveBeenCalledTimes(1);
  });
});
