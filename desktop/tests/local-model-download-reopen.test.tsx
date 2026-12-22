// @vitest-environment jsdom
// Local models reopened mid-download, and a download refused before its first byte.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { LocalModelBrowser } from '../src/renderer/components/LocalModelBrowser';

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
  it('says why on the model card and offers Try again', async () => {
    const download = vi.fn().mockResolvedValue({ downloadId: '01A' });
    const c = claude([], {
      curated: vi.fn().mockResolvedValue([{ id: 'm', label: 'Model M', hfRepo: 'o/M-GGUF', quantDefault: 'Q4_K_M', notes: '' }]),
      quants: vi.fn().mockResolvedValue([{ quant: 'Q4_K_M', description: '', files: ['M-Q4_K_M.gguf'], totalSizeBytes: 5e9, sha256ByFile: {}, fit: { fit: 'ok', label: 'ok', breakdown: { modelBytes: 5e9, contextBytes: 1, contextLength: 1 } } }]),
      download,
    });
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getByText('Download')).toBeTruthy());
    act(() => c.push({ ...progress, receivedBytes: 0, state: 'error', message: 'Hugging Face responded with HTTP 403.' }));
    expect(screen.getByText('Hugging Face responded with HTTP 403.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Try again')); });
    expect(download).toHaveBeenCalledTimes(1);
    act(() => c.push({ ...progress, downloadId: '01B', receivedBytes: 0, state: 'downloading' }));
    expect(screen.queryByText('Hugging Face responded with HTTP 403.')).toBeNull();
  });
});
