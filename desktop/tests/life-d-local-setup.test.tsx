// @vitest-environment jsdom
// First-run local setup and the model pickers: what a newcomer is told and offered.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { LocalModelSetup } from '../src/renderer/components/first-run/LocalModelSetup';
import { LocalModelDownloadStrip, type SetupDownloadStatus } from '../src/renderer/components/LocalModelDownloadStrip';
import { clearSetupDownloadFor, computeSetupDownloadStatus, readSetupDownload, writeSetupDownload } from '../src/main/first-run-local';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { modelsChannels } from '../src/main/ipc/models';
import { IPC } from '../src/shared/backend-contract';

const stateDir = vi.hoisted(() => ({ path: '' }));
vi.mock('../src/main/first-run', () => ({ firstRunStateDir: () => stateDir.path }));

afterEach(() => { cleanup(); delete (window as any).claude; });

beforeEach(() => { Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: queueBrowserStorage() }); });

const settle = async () => { await act(async () => {}); };

function pickerBridge(providers: unknown[], catalog: unknown[]) {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    providers: { list: vi.fn().mockResolvedValue(providers), catalog: vi.fn().mockResolvedValue(catalog) },
    models: { onDownloadProgress: () => () => {} },
  };
}
const openList = async () => { fireEvent.click(await screen.findByRole('button', { name: /^Model:/ })); await settle(); };

const OPENROUTER = { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true };
const MINE = { id: 'mine', type: 'openai-compatible', label: 'My service', ready: true };
const orRows = [
  { id: '~deepseek/deepseek-pro-latest', providerId: 'openrouter', label: 'Recommended one' },
  { id: 'vendor/unrecommended', providerId: 'openrouter', label: 'Buried one' },
];

describe('models from a service the person added', () => {
  it('are listed without typing a name, while OpenRouter stays curated', async () => {
    pickerBridge([OPENROUTER, MINE], [...orRows, { id: 'm1', providerId: 'mine', label: 'My model' }]);
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} terminal={{ selected: false, onSelect: () => {} }} />);
    await openList();
    const mine = await screen.findByRole('button', { name: /^My model/ });
    expect(screen.queryByRole('button', { name: /^Buried one/ })).toBeNull();
    // Above the blank terminal, not after it.
    const terminal = screen.getByRole('button', { name: /^Terminal/ });
    expect(mine.compareDocumentPosition(terminal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a service with a huge catalogue stays curated', async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `big-${i}`, providerId: 'mine', label: `Big model ${i}` }));
    pickerBridge([OPENROUTER, MINE], [...orRows, ...many]);
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openList();
    await screen.findByRole('button', { name: /^Recommended one/ });
    expect(screen.queryByRole('button', { name: /^Big model/ })).toBeNull();
  });
});

describe('the chosen model', () => {
  it('leads its own list even when nothing else would put it there', async () => {
    pickerBridge([OPENROUTER], orRows);
    render(<ModelPicker value={{ runtime: 'native', providerId: 'openrouter', modelId: 'vendor/unrecommended' }} onSelect={() => {}} includeClaude={false} />);
    await openList();
    const chosen = await screen.findByRole('button', { name: /^Buried one/ });
    const other = screen.getByRole('button', { name: /^Recommended one/ });
    expect(chosen.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('first-run local model', () => {
  it('says before the download that it is slower and less accurate than paid assistants', async () => {
    (window as any).claude = { firstRun: { localSetup: () => new Promise(() => {}) } };
    render(<LocalModelSetup onBack={() => {}} />);
    expect(screen.getByText(/slower and makes more mistakes than paid assistants/)).toBeInTheDocument();
  });

  // App cannot be mounted in a unit test.
  it('the first-time form does not offer the blank terminal', () => {
    const app = readFileSync(path.join(__dirname, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain('includeTerminal={!firstTimeWelcome}');
  });
});

describe('a paused setup download', () => {
  const paused: SetupDownloadStatus = { state: 'stopped', modelLabel: 'Qwen', percent: 40, minutesLeft: null, problem: 'The download is paused.', modelId: 'qwen' };

  it('can be cancelled as well as resumed, after asking', async () => {
    const del = vi.fn(async () => true);
    (window as any).claude = { firstRun: { localDownload: async () => paused }, models: { delete: del } };
    render(<LocalModelDownloadStrip sessionId="s1" />);
    await settle();
    expect(screen.getByRole('button', { name: 'Resume download' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(del).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete download' }));
    await settle();
    expect(del).toHaveBeenCalledWith('qwen', undefined);
  });

  const record = { repo: 'o/r', quant: 'Q4', label: 'Qwen', startedAt: 0 };
  const row = { id: 'qwen', repo: 'o/r', quant: 'Q4', status: 'unfinished', sizeBytes: 4, totalSizeBytes: 10, paused: true } as any;

  it('names its model, so it can be deleted', () => {
    const s = computeSetupDownloadStatus({ record, otherUsable: false, live: null, installed: [row], now: 0, runner: { installed: true, error: null } });
    expect(s).toMatchObject({ state: 'stopped', modelId: 'qwen' });
  });

  it('the delete channel reads the model before its files go, then ends the band', async () => {
    const dir = stateDir.path = mkdtempSync(path.join(tmpdir(), 'life-d-'));
    try {
      writeSetupDownload(dir, record);
      let files = [row];
      const engineManager = { refuseWhileAnswering: () => {}, installedModels: async () => files, deleteModel: async () => { files = []; } };
      const del = modelsChannels.find((d) => d.name === IPC.MODELS_DELETE)!;
      await del.handler({ id: 'qwen' } as never, { door: 'desktop', runtime: { engineManager } } as never);
      expect(readSetupDownload(dir)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('deleting its model ends the setup band; deleting another does not', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'life-d-'));
    try {
      writeSetupDownload(dir, record);
      clearSetupDownloadFor(dir, { ...row, quant: 'Q8' });
      expect(readSetupDownload(dir)).not.toBeNull();
      clearSetupDownloadFor(dir, row);
      expect(readSetupDownload(dir)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
