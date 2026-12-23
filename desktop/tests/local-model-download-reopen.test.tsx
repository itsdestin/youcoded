// @vitest-environment jsdom
// Local models reopened mid-download, a download refused before its first byte, and the small form and search dead ends.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { LocalModelBrowser } from '../src/renderer/components/LocalModelBrowser';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { ModelSettingsDialog } from '../src/renderer/components/LocalModelSettingsDialog';
import { LocalAppConnect } from '../src/renderer/components/first-run/LocalAppConnect';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const progress = { downloadId: '01A', repo: 'o/M-GGUF', quant: 'Q4_K_M', parts: 1, currentPart: 1, totalBytes: 5e9, receivedBytes: 4e9 };

function claude(installed: unknown[], extra: Record<string, unknown> = {}) {
  let push: (p: unknown) => void = () => {};
  (globalThis as any).window.claude = {
    native: { supported: true },
    models: {
      installed: vi.fn().mockResolvedValue(installed),
      curated: vi.fn().mockResolvedValue([]),
      onDownloadProgress: vi.fn((cb) => { push = cb; return () => {}; }),
      ...extra,
    },
  };
  return { push: (p: unknown) => push(p) };
}

describe('Local models reopened while a download is checking or quiet', () => {
  it('shows the running download with Pause, not "Download interrupted"', async () => {
    claude([{
      id: 'M-Q4_K_M', sizeBytes: 4e9, quant: 'Q4_K_M', quantDescription: null, parts: 1, status: 'unfinished',
      partsPresent: 0, totalSizeBytes: 5e9, repo: 'o/M-GGUF', download: { ...progress, state: 'verifying' },
    }]);
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getByText('Pause')).toBeTruthy());
    expect(screen.getByText(/^Verifying ·/)).toBeTruthy();
    expect(screen.queryByText('Download interrupted')).toBeNull();
  });
});

describe('a download the server refuses before any data', () => {
  // The rows are what main really returns: its manifest is written before the first byte, so a refused
  // download is an unfinished row (pinned by tests/model-manager.test.ts).
  it('says why once, on its Installed row, and the reason does not come back after deleting it', async () => {
    const row = {
      id: 'M-Q4_K_M', sizeBytes: 0, quant: 'Q4_K_M', quantDescription: null, parts: 1, status: 'unfinished',
      partsPresent: 0, totalSizeBytes: 5e9, repo: 'o/M-GGUF',
    };
    let rows: unknown[] = [];
    const c = claude([], {
      installed: vi.fn(async () => rows),
      curated: vi.fn().mockResolvedValue([{ id: 'm', label: 'Model M', hfRepo: 'o/M-GGUF', quantDefault: 'Q4_K_M', notes: '' }]),
      quants: vi.fn().mockResolvedValue([{ quant: 'Q4_K_M', description: '', files: ['M-Q4_K_M.gguf'], totalSizeBytes: 5e9, sha256ByFile: {}, fit: { fit: 'ok', label: 'ok', breakdown: { modelBytes: 5e9, contextBytes: 1, contextLength: 1 } } }]),
      delete: vi.fn(async () => { rows = []; }),
    });
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getByText('Download')).toBeTruthy());
    rows = [row];
    await act(async () => { c.push({ ...progress, receivedBytes: 0, state: 'error', message: 'Hugging Face responded with HTTP 403.' }); });
    expect(screen.getAllByText('Hugging Face responded with HTTP 403.')).toHaveLength(1);
    expect(screen.getAllByText('Resume')).toHaveLength(2); // the row and its card
    fireEvent.click(screen.getByText('Delete'));
    await act(async () => { fireEvent.click(screen.getByText('Delete download')); });
    expect(screen.queryByText('Resume')).toBeNull();
    expect(screen.queryByText('Hugging Face responded with HTTP 403.')).toBeNull();
    expect(screen.getByText('Download')).toBeTruthy();
  });
});

describe('two versions with the same quality tag', () => {
  it('keeps the installed one as it is while its sibling downloads', async () => {
    const base = { quant: 'Q4_K_M', quantDescription: null, parts: 1, repo: 'o/M-GGUF' };
    claude([
      { ...base, id: 'M-Q4_K_M', sizeBytes: 5e9, status: 'complete', partsPresent: 1, totalSizeBytes: null },
      { ...base, id: 'M-long-Q4_K_M', sizeBytes: 4e9, status: 'unfinished', partsPresent: 0, totalSizeBytes: 5e9,
        download: { ...progress, state: 'downloading', modelId: 'M-long-Q4_K_M' } },
    ]);
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getAllByText('Pause')).toHaveLength(1));
    expect(screen.getAllByText('Delete')).toHaveLength(1);
  });
});

describe('a model already on this computer', () => {
  const row = { id: 'M-Q4_K_M', sizeBytes: 5e9, quant: 'Q4_K_M', quantDescription: null, parts: 1, status: 'complete', partsPresent: 1, totalSizeBytes: null, repo: 'o/M-GGUF' };
  const option = (files: string[], variant?: string) => ({ quant: 'Q4_K_M', ...(variant ? { variant } : {}), description: '', files, totalSizeBytes: 5e9, sha256ByFile: {}, fit: { fit: 'fits', label: 'ok' } });
  const open = (props: { setup?: boolean } = {}) => {
    claude([row], {
      curated: vi.fn().mockResolvedValue([{ id: 'm', label: 'Model M', hfRepo: 'o/M-GGUF', quantDefault: 'Q4_K_M', notes: '' }]),
      quants: vi.fn().mockResolvedValue([option(['M-Q4_K_M.gguf']), option(['M-long-Q4_K_M.gguf'], 'long')]),
    });
    render(<LocalModelBrowser {...props} />);
  };

  it('says Installed on its card and version instead of offering Download', async () => {
    open();
    await waitFor(() => expect(screen.getByText('Model M')).toBeTruthy());
    fireEvent.click(screen.getByText('Model M'));
    // Card and its own version say Installed; the other version of the same quality is still offered.
    await waitFor(() => expect(screen.getAllByText('Installed', { selector: 'span' }).length).toBeGreaterThanOrEqual(2));
    expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);
  });

  it('keeps Download when the only copy is on an unplugged drive', async () => {
    claude([{ ...row, folder: { path: '/mnt/d', name: 'SanDisk', connected: false } }], {
      curated: vi.fn().mockResolvedValue([{ id: 'm', label: 'Model M', hfRepo: 'o/M-GGUF', quantDefault: 'Q4_K_M', notes: '' }]),
      quants: vi.fn().mockResolvedValue([option(['M-Q4_K_M.gguf'])]),
    });
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy());
    expect(screen.queryByText('Installed', { selector: 'span' })).toBeNull();
  });

  // In first-run setup, pressing Download on a file that is already there is what finishes setup.
  it('keeps Download during setup', async () => {
    claude([row], {
      curated: vi.fn().mockResolvedValue([{ id: 'm', label: 'Model M', hfRepo: 'o/M-GGUF', quantDefault: 'Q4_K_M', notes: '' }]),
      quants: vi.fn().mockResolvedValue([option(['M-Q4_K_M.gguf'])]),
    });
    render(<LocalModelBrowser setup />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy());
  });
});

describe('search and listing dead ends', () => {
  it('a failed search claims no cause and can be tried again', async () => {
    const search = vi.fn().mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValue([{ repo: 'o/Empty-GGUF', downloads: 3 }]);
    claude([], { search, quants: vi.fn().mockResolvedValue([]) });
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getByLabelText('Search models')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'empty' } });
    await waitFor(() => expect(screen.getByText("Couldn't search Hugging Face.")).toBeTruthy());
    fireEvent.click(screen.getByText('Try again'));
    await waitFor(() => expect(screen.getByText('o/Empty-GGUF')).toBeTruthy());
    // a repo whose file names cannot be read says so instead of opening blank
    fireEvent.click(screen.getByText('o/Empty-GGUF'));
    await waitFor(() => expect(screen.getByText("YouCoded can't download any file on this page.")).toBeTruthy());
  });
});

describe('typed settings are not lost', () => {
  it('Escape in a model\'s settings saves what was typed', async () => {
    const setSettings = vi.fn().mockResolvedValue(null);
    claude([], {
      settings: vi.fn().mockResolvedValue({ contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '' }),
      setSettings,
    });
    const onClose = vi.fn();
    render(<EscCloseProvider><ModelSettingsDialog open modelId="m" name="M" onClose={onClose} /></EscCloseProvider>);
    await waitFor(() => expect(screen.getByLabelText('Context length for this model')).toBeTruthy());
    const box = screen.getByLabelText('Context length for this model');
    fireEvent.change(box, { target: { value: '8192' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Escape' }); });
    expect(onClose).toHaveBeenCalled();
    expect(setSettings).toHaveBeenCalledWith('m', { contextLength: 8192 });
  });

  // Main only rejects a bad option after running the engine, by which time the dialog is gone.
  it('a setting refused after the dialog closed is still said', async () => {
    claude([], {
      settings: vi.fn().mockResolvedValue({ contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '' }),
      setSettings: vi.fn().mockRejectedValue(new Error('Unknown option --tmep.')),
    });
    const said: string[] = [];
    const listen = (e: Event) => said.push((e as CustomEvent).detail.message);
    window.addEventListener('youcoded:notice', listen);
    function Host() {
      const [open, setOpen] = React.useState(true);
      return open ? <ModelSettingsDialog open modelId="m" name="M" onClose={() => setOpen(false)} /> : <p>closed</p>;
    }
    render(<EscCloseProvider><Host /></EscCloseProvider>);
    await waitFor(() => expect(screen.getByText('Advanced')).toBeTruthy());
    fireEvent.click(screen.getByText('Advanced'));
    const box = screen.getByLabelText('Extra engine settings');
    fireEvent.change(box, { target: { value: '--tmep 1' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Escape' }); });
    expect(screen.getByText('closed')).toBeTruthy();
    expect(said).toContain('M: Unknown option --tmep.');
    window.removeEventListener('youcoded:notice', listen);
  });

  it('a context length under 1024 says why it went back', async () => {
    const setSettings = vi.fn();
    claude([], { settings: vi.fn().mockResolvedValue({ contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '' }), setSettings });
    render(<ModelSettingsDialog open modelId="m" name="M" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Context length for this model')).toBeTruthy());
    const box = screen.getByLabelText('Context length for this model');
    fireEvent.change(box, { target: { value: '32' } });
    fireEvent.blur(box);
    expect(screen.getByText('Context length must be at least 1024 tokens.')).toBeTruthy();
    fireEvent.change(box, { target: { value: '3' } });
    expect(screen.queryByText('Context length must be at least 1024 tokens.')).toBeNull();
    expect(setSettings).not.toHaveBeenCalled();
  });

  it('Enter in the local app address box connects', async () => {
    const connectLocalApp = vi.fn().mockResolvedValue({ ok: true });
    (globalThis as any).window.claude = { firstRun: { connectLocalApp }, models: { detectEndpoints: vi.fn().mockResolvedValue([]) } };
    render(<LocalAppConnect onBack={() => {}} />);
    const box = screen.getByLabelText(/address/i);
    fireEvent.change(box, { target: { value: 'http://localhost:8080/v1' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(connectLocalApp).toHaveBeenCalledWith('http://localhost:8080/v1', 'http://localhost:8080/v1');
  });
});

describe('a paused download', () => {
  const row = { id: 'M-Q4_K_M', sizeBytes: 2e9, quant: 'Q4_K_M', quantDescription: 'Recommended balance of quality and size', parts: 1, status: 'unfinished', paused: true, partsPresent: 0, totalSizeBytes: 5e9, repo: 'o/M-GGUF' };
  const option = { quant: 'Q4_K_M', description: '', files: ['M-Q4_K_M.gguf'], totalSizeBytes: 5e9, sha256ByFile: {}, fit: { fit: 'fits', label: 'ok' } };

  it.each([false, true])('is not headed Installed, and its card resumes instead of offering Download (setup %s)', async (setup) => {
    const resume = vi.fn().mockResolvedValue({ downloadId: '01B' });
    claude([row], {
      resume,
      curated: vi.fn().mockResolvedValue([{ id: 'm', label: 'Model M', hfRepo: 'o/M-GGUF', quantDefault: 'Q4_K_M', notes: '' }]),
      quants: vi.fn().mockResolvedValue([option]),
    });
    render(<LocalModelBrowser setup={setup} />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(2)); // the row and the card
    expect(screen.getByText('Your models')).toBeTruthy();
    expect(screen.queryByText('Installed')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Resume' })[1]); });
    expect(resume).toHaveBeenCalledWith('M-Q4_K_M');
  });

  it('shows the plain description without the quality code', async () => {
    claude([row]);
    render(<LocalModelBrowser />);
    expect(await screen.findByText('Recommended balance of quality and size')).toBeTruthy();
    expect(screen.queryByText(/Q4_K_M ·/)).toBeNull();
  });

  it('brings the delete confirm into view when it opens', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    claude([row]);
    render(<LocalModelBrowser />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
    delete (Element.prototype as any).scrollIntoView;
  });
});
