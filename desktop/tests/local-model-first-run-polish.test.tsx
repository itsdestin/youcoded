// @vitest-environment jsdom
// First run and the setup download: offline, cancel, "ready", sizes, and re-checking local apps.
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepoCard } from '../src/renderer/components/LocalModelBrowser';
import { LocalModelDownloadStrip } from '../src/renderer/components/LocalModelDownloadStrip';
import { LocalModelRow } from '../src/renderer/components/LocalModelRow';
import { LocalModelSetup } from '../src/renderer/components/first-run/LocalModelSetup';
import { LocalAppConnect } from '../src/renderer/components/first-run/LocalAppConnect';
import { LocalModelsBlock } from '../src/renderer/components/ModelProviderBlocks';
import { createReadyNotice } from '../src/main/first-run-local';
import GuideTour from '../src/renderer/components/guide/GuideTour';

vi.mock('../src/renderer/components/Icons', async (orig) => ({ ...(await orig() as object), ThemeMascot: () => null }));
vi.mock('../src/renderer/components/EngineCard', () => ({ default: () => null }));
vi.mock('../src/renderer/components/ModelFoldersCard', () => ({
  ModelFoldersCard: () => null, DownloadFolderNotice: () => null, onModelFoldersChanged: () => () => {},
}));

const OFFLINE = 'You’re not connected to the internet. Downloading a model needs it once.';
const online = (v: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => v });
const settle = async () => { await act(async () => {}); };
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

afterEach(() => { cleanup(); vi.useRealTimers(); online(true); delete (window as any).claude; });

const QUANT = { quant: 'Q4_K_M', totalSizeBytes: 6_900_000_000, files: ['m.gguf'], sha256ByFile: {}, fit: { fit: 'fits', label: 'Fits' } };
function Card() {
  const ref = useRef<Record<string, any>>({});
  return <RepoCard repo="a/b" label="B" autoResolve offlineNotice downloads={{}} quantOptsByKeyRef={ref as any} expanded={false} onToggle={() => {}} />;
}

describe('a model card', () => {
  it('says there is no internet, with Try again that asks again', async () => {
    online(false);
    const quants = vi.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue([QUANT]);
    (window as any).claude = { models: { quants } };
    render(<Card />); await settle();
    expect(screen.getByText(OFFLINE)).toBeTruthy();
    online(true);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await settle();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  it('gives a rough download time next to the size', async () => {
    (window as any).claude = { models: { quants: vi.fn(async () => [QUANT]) } };
    render(<Card />); await settle();
    expect(screen.getByText('about 9 min on fast internet')).toBeTruthy();
  });

  it('a small download counts in MB', () => {
    (window as any).claude = { models: { onDownloadProgress: () => () => {} } };
    render(<LocalModelRow onRefresh={async () => {}} model={{ id: 'tiny', sizeBytes: 1_000_000, totalSizeBytes: 135_000_000, status: 'unfinished', parts: 1, partsPresent: 0, quant: 'Q4_K_M', repo: 'a/b' } as any} />);
    expect(screen.getByText('1% — 1 MB of 135 MB')).toBeTruthy();
    cleanup();
    render(<LocalModelRow onRefresh={async () => {}} model={{ id: 'tiny', sizeBytes: 0, totalSizeBytes: 135_000_000, status: 'unfinished', parts: 1, partsPresent: 0, quant: 'Q4_K_M', repo: 'a/b' } as any} />);
    expect(screen.getByText('0% — 0 MB of 135 MB')).toBeTruthy();
  });
});

describe('the setup download band', () => {
  const downloading = { state: 'downloading', modelLabel: 'Qwen', percent: 10, minutesLeft: 3, downloadId: 'd1', modelId: 'qwen-id' };

  it('Cancel asks first, then stops the download and deletes what arrived', async () => {
    let push: (p: any) => void = () => {};
    const del = vi.fn(async () => true);
    const downloadCancel = vi.fn(async () => { push({ downloadId: 'd1', state: 'cancelled' }); return true; });
    (window as any).claude = {
      firstRun: { localDownload: async () => downloading },
      models: { downloadCancel, delete: del, onDownloadProgress: (cb: any) => { push = cb; return () => {}; } },
    };
    render(<LocalModelDownloadStrip sessionId="s1" />); await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(downloadCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete download' })); await settle();
    expect(downloadCancel).toHaveBeenCalledWith('d1');
    expect(del).toHaveBeenCalledWith('qwen-id', undefined);
  });

  it('says the assistant is ready when the download it was showing finishes, then goes away', async () => {
    vi.useFakeTimers();
    let answer: unknown = downloading;
    (window as any).claude = { firstRun: { localDownload: async () => answer } };
    const view = render(<LocalModelDownloadStrip sessionId="s1" />); await settle();
    answer = { state: 'done', modelLabel: 'Qwen', percent: 100, minutesLeft: null };
    await tick(1000);
    expect(screen.getByText('Your assistant is ready')).toBeTruthy();
    await tick(10_000);
    expect(view.container.textContent).toBe('');
  });

  it('a chat opened after it finished says nothing', async () => {
    (window as any).claude = { firstRun: { localDownload: async () => ({ state: 'done', modelLabel: 'Qwen', percent: 100, minutesLeft: null }) } };
    const view = render(<LocalModelDownloadStrip sessionId="s2" />); await settle();
    expect(view.container.textContent).toBe('');
  });

  it('main repeats "done" for a few seconds, so every showing band hears it', () => {
    const notice = createReadyNotice();
    const done = { state: 'done' as const, modelLabel: 'Qwen', percent: 100, minutesLeft: null };
    expect(notice.read(0)).toBeNull();
    notice.note(done, 1000);
    expect(notice.read(5000)).toEqual(done);
    expect(notice.read(60_000)).toBeNull();
  });

  it('on the new-chat screen, the tour moves to the top instead of sitting on Pause', async () => {
    (window as any).claude = { firstRun: { localDownload: async () => downloading } };
    const stops = [{ id: 'a', screen: 'welcome', text: 'Tour words', pose: 'welcome' }] as any;
    render(<><LocalModelDownloadStrip sessionId={null} /><GuideTour stops={stops} onOpenScreen={() => {}} onExit={() => {}} /></>);
    await settle();
    const bubble = document.querySelector('[data-guide-bubble]') as HTMLElement;
    expect(bubble.style.top).not.toBe('');
    expect(bubble.style.bottom).toBe('');
  });
});

describe('a model app on this computer', () => {
  it('says none was found, and Check again visibly looks', async () => {
    vi.useFakeTimers();
    const detectEndpoints = vi.fn(async () => []);
    (window as any).claude = { models: { detectEndpoints } };
    render(<LocalAppConnect onBack={() => {}} />); await settle();
    expect(screen.getByText('No Ollama or LM Studio found running.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' })); await settle();
    expect((screen.getByRole('button', { name: 'Looking…' }) as HTMLButtonElement).disabled).toBe(true);
    await tick(1000);
    expect(detectEndpoints).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
  });

  it('a search that failed is not "none found", and offers one way to retry', async () => {
    const detectEndpoints = vi.fn().mockRejectedValueOnce(new Error('x')).mockReturnValue(new Promise(() => {}));
    (window as any).claude = { models: { detectEndpoints } };
    render(<LocalAppConnect onBack={() => {}} />); await settle();
    expect(screen.getByText('Couldn’t look for model apps.')).toBeTruthy();
    expect(screen.queryByText('No Ollama or LM Studio found running.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await settle();
    expect(screen.queryByText('No Ollama or LM Studio found running.')).toBeNull();
  });

  it('the free-model screen says Back, not Back to sign-in', async () => {
    (window as any).claude = { firstRun: { localSetup: () => new Promise(() => {}) } };
    render(<LocalModelSetup onBack={() => {}} />);
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
  });

  it('Check again in Settings re-tests the saved apps', async () => {
    let up = true;
    const test = vi.fn(async () => (up ? { ok: true, message: 'Connected.' } : { ok: false, message: 'Ollama isn’t running.' }));
    (window as any).claude = {
      native: { supported: true },
      models: { detectEndpoints: async () => [], curated: async () => [], installed: async () => [], onDownloadProgress: () => () => {} },
      providers: {
        list: async () => [{ id: 'o', label: 'Ollama', type: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', enabled: true, ready: true, hasKey: false }],
        test,
      },
    };
    render(<LocalModelsBlock />); await settle(); await settle();
    expect(screen.queryByText('Not connected')).toBeNull();
    up = false;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' })); await settle();
    expect(screen.getByText('Not connected')).toBeTruthy();
    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' })); await settle();
    expect(screen.queryByText('Not connected')).toBeNull();
  });
});
