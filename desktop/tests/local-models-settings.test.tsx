// @vitest-environment jsdom
//
// Settings -> Local models: one row per downloaded (or half-downloaded) model, the size breakdown bubble, and each
// model's own Settings dialog. Real LocalModelRow / SizeLine against a hand-built window.claude.models.
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { SizeLine, FitPill } from '../src/renderer/components/local-model-fit';
import { LocalModelRow } from '../src/renderer/components/LocalModelRow';
import { setModelSettingsPollMs } from '../src/renderer/components/LocalModelSettingsDialog';
import type { DownloadProgress, FitEstimate, InstalledLocalModel, StoredModelSettings } from '../src/shared/model-manager-types';

// ── fixtures ────────────────────────────────────────────────────────────────
const unfinished: InstalledLocalModel = {
  id: 'Half-UD-Q4_K_XL-00001-of-00004', sizeBytes: 79_674_559_677,
  quant: 'UD-Q4_K_XL', quantDescription: 'Balanced', parts: 4, status: 'unfinished',
  partsPresent: 2, totalSizeBytes: 121_334_654_784, repo: 'unsloth/Half-GGUF',
};
const untraceable: InstalledLocalModel = {
  ...unfinished, id: 'Old-UD-Q4_K_XL-00001-of-00002', status: 'untraceable',
  totalSizeBytes: null, repo: null, parts: 2, partsPresent: 1,
};
const COMPLETE: InstalledLocalModel = { ...unfinished, id: 'gemma-4-E4B-it-UD-Q4_K_XL', status: 'complete', parts: 1, partsPresent: 1, totalSizeBytes: 2_580_000_000, sizeBytes: 2_580_000_000 };
const SETTINGS: StoredModelSettings = { contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '', memoryWarningDismissed: null };
const liveOf = (state: DownloadProgress['state'], extra: Partial<DownloadProgress> = {}): DownloadProgress => ({
  downloadId: 'live-1', repo: 'unsloth/Half-GGUF', quant: 'UD-Q4_K_XL', state,
  receivedBytes: 85_000_000_000, totalBytes: 121_334_654_784, parts: 4, currentPart: 3, ...extra,
});
// Electron re-throws a rejected invoke wearing this wrapper; the person must never see it.
const wrapped = (channel: string, reason: string) => new Error(`Error invoking remote method '${channel}': Error: ${reason}`);

type Reply = { resolve: (v: StoredModelSettings) => void; reject: (e: unknown) => void };
/** Models API whose polls and saves resolve only when the test says so (the first read answers at once so the dialog opens). */
function install(overrides: Record<string, any> = {}, firstRead: StoredModelSettings | null = SETTINGS) {
  const reads: Reply[] = [];
  const saves: Reply[] = [];
  let readCount = 0;
  const models: Record<string, any> = {
    resume: vi.fn().mockResolvedValue({ downloadId: 'd1' }),
    delete: vi.fn().mockResolvedValue(true),
    downloadCancel: vi.fn().mockResolvedValue(true),
    onDownloadProgress: vi.fn().mockReturnValue(() => {}),
    settings: vi.fn(() => {
      readCount += 1;
      if (readCount === 1) return Promise.resolve(firstRead);
      return new Promise<StoredModelSettings>((resolve, reject) => { reads.push({ resolve, reject }); });
    }),
    setSettings: vi.fn(() => new Promise<StoredModelSettings>((resolve, reject) => { saves.push({ resolve, reject }); })),
    ...overrides,
  };
  (window as any).claude = { models };
  return { models, reads, saves };
}

const clickText = (t: string | RegExp) => act(async () => { fireEvent.click(screen.getByText(t)); });
const switchOn = () => screen.getByLabelText('Keep loaded').getAttribute('aria-checked') === 'true';
const settle = async (resolveFn: () => void) => { await act(async () => { resolveFn(); await Promise.resolve(); }); };

async function openDialog(model = COMPLETE) {
  render(<LocalModelRow model={model} onRefresh={async () => {}} />);
  await act(async () => { fireEvent.click(screen.getByLabelText(/^Settings for /)); });
  await waitFor(() => expect(screen.getByLabelText('Keep loaded')).toBeTruthy());
}
async function openAdvancedFlags() {
  await clickText('Advanced');
  return screen.getByLabelText('Extra engine settings');
}

let shippedPollMs = 0;
/** Longer than one poll tick (50 ms), so "nothing happened" means the poll got its chance. */
const APOLL = 250;
const POLLED = { timeout: 3_000, interval: 20 } as const;

afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

describe('a model row', () => {
  it('an interrupted download offers Resume and Delete, shows real progress, and resumes by model id', async () => {
    const { models } = install();
    render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    // WHY closest(): the options live INSIDE the shared notice box, not loose beside the row.
    const notice = screen.getByText(/interrupted/i).closest('.rounded-lg.border') as HTMLElement;
    expect(notice.contains(screen.getByText('Resume'))).toBe(true);
    expect(notice.contains(screen.getByText('Delete'))).toBe(true);
    expect(screen.getByText(/66%.*79\.7/).textContent).toContain('121.3');
    await clickText('Resume');
    expect(models.resume).toHaveBeenCalledWith(unfinished.id);
  });

  it('a download the person paused says Paused, not interrupted', () => {
    install();
    render(<LocalModelRow model={{ ...unfinished, paused: true }} onRefresh={async () => {}} />);
    expect(screen.getByText('Paused')).toBeTruthy();
    expect(screen.queryByText(/interrupted/i)).toBeNull();
  });

  it('a refused resume or add-vision says why, without Electron wrapper text', async () => {
    const { models } = install({ addVision: vi.fn().mockRejectedValue(wrapped('models:add-vision', 'The model is busy right now.')) });
    models.resume.mockRejectedValue(wrapped('models:resume', 'Not enough free space: needs 40.0 GB.'));
    render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    await clickText('Resume');
    // Anchored whole-text match: a substring would still pass with the wrapper in front.
    await waitFor(() => expect(screen.getByText('Not enough free space: needs 40.0 GB.')).toBeTruthy());
    cleanup();
    render(<LocalModelRow model={{ ...COMPLETE, vision: 'available' }} onRefresh={async () => {}} />);
    await clickText('Add vision');
    expect(models.addVision).toHaveBeenCalledWith(COMPLETE.id);
    await waitFor(() => expect(screen.getByText('The model is busy right now.')).toBeTruthy());
  });

  it('a download that failed after starting shows the downloader’s message and can be resumed again', () => {
    install();
    render(<LocalModelRow model={unfinished} progress={liveOf('error', { message: 'Hugging Face responded with HTTP 503.' })} onRefresh={async () => {}} />);
    expect(screen.getByText('Hugging Face responded with HTTP 503.')).toBeTruthy();
    expect(screen.getByText('Resume')).toBeTruthy();
  });

  it('a live download shows a bar and Pause, with no Resume or Delete (a stop button that loses 74 GB is a mistake)', () => {
    install();
    render(<LocalModelRow model={unfinished} progress={liveOf('downloading')} onRefresh={async () => {}} />);
    const downloadingLine = screen.getByText(/70%.*85\.0/).textContent!;
    expect(downloadingLine).toMatch(/121\.3.*3 of 4/);
    expect(downloadingLine).toMatch(/download/i);
    // A file being checked must read differently from one still arriving.
    cleanup();
    render(<LocalModelRow model={unfinished} progress={liveOf('verifying')} onRefresh={async () => {}} />);
    const verifyingLine = screen.getByText(/70%.*85\.0/).textContent!;
    expect(verifyingLine).toMatch(/121\.3.*3 of 4/);
    expect(verifyingLine).toMatch(/verif/i);
    expect(verifyingLine).not.toBe(downloadingLine);
    cleanup();
    render(<LocalModelRow model={unfinished} progress={liveOf('downloading')} onRefresh={async () => {}} />);
    expect(screen.getByLabelText('Download progress')).toBeTruthy();
    expect(screen.queryByText('Resume')).toBeNull();
    expect(screen.queryByText('Delete')).toBeNull();
    expect(screen.getByText('Pause')).toBeTruthy();
  });

  it('an untraceable download offers no Resume and no percentage, but Delete sits in its notice', () => {
    install();
    render(<LocalModelRow model={untraceable} onRefresh={async () => {}} />);
    expect(screen.queryByText('Resume')).toBeNull();
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.getByText(/79\.7 GB/)).toBeTruthy();
    const notice = screen.getByText(/damaged/i).closest('.rounded-lg.border') as HTMLElement;
    expect(notice.contains(screen.getByText('Delete'))).toBe(true);
  });

  it('deleting names the bytes at stake, and a stale live stream is cancelled first and awaited before the delete', async () => {
    const { models } = install();
    const order: string[] = [];
    let emit: ((p: DownloadProgress) => void) | null = null;
    models.onDownloadProgress.mockImplementation((cb: (p: DownloadProgress) => void) => { emit = cb; return () => {}; });
    models.downloadCancel.mockImplementation(async () => { order.push('cancel'); emit?.(liveOf('cancelled')); return true; });
    models.delete.mockImplementation(async () => { order.push('delete'); return true; });

    const { rerender } = render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    await clickText('Delete');
    expect(screen.getByText(/79\.7 GB/)).toBeTruthy();
    // WHY rerender: Delete is hidden while bytes move, so the only way in is a progress event landing after the ask.
    rerender(<LocalModelRow model={unfinished} progress={liveOf('downloading')} onRefresh={async () => {}} />);
    await clickText('Delete download');
    await waitFor(() => expect(order).toEqual(['cancel', 'delete']));
  });

  it('when the engine is not ready, reading or saving settings says so plainly instead of blanking or crashing', async () => {
    // Over the remote link the host can answer "nothing at all"; neither case may become developer text or a forever spinner.
    install({}, null);
    render(<LocalModelRow model={COMPLETE} onRefresh={async () => {}} />);
    await clickText('Settings');
    await waitFor(() => expect(screen.getByText(/not available yet/i)).toBeTruthy());
    expect(screen.queryByText(/Cannot read properties/)).toBeNull();
    cleanup();

    install({ setSettings: vi.fn().mockResolvedValue(null) });
    await openDialog();
    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    await waitFor(() => expect(screen.getByText(/did not save/i)).toBeTruthy());
    expect(screen.queryByText(/Loading settings/)).toBeNull();
    expect(screen.getByLabelText('Keep loaded')).toBeTruthy();
  });
});

describe('the size breakdown bubble', () => {
  const MODEL_BYTES = 2_580_000_000;
  const ADVICE = "Lower this model's context length in its Settings to shrink this.";
  const quantWith = (breakdown: Partial<NonNullable<FitEstimate['breakdown']>>, fit: FitEstimate['fit'] = 'tight') => ({
    totalSizeBytes: MODEL_BYTES, quant: 'UD-Q4_K_XL',
    fit: { fit, label: 'x', breakdown: { modelBytes: MODEL_BYTES, contextBytes: 1_744_830_464, contextLength: 32768, ...breakdown } } as FitEstimate,
  });
  // WHY pointerType: the bubble ignores the phantom mouse events a touchscreen replays after a tap.
  const open = (q: ReturnType<typeof quantWith>) => {
    render(<SizeLine q={q} />);
    fireEvent.pointerEnter(screen.getByLabelText(/is made of$/), { pointerType: 'mouse' });
  };

  it('ends with the estimator’s advice when sent and shows none when not', () => {
    open(quantWith({ advice: ADVICE }));
    // Order is the behaviour: the advice is the LAST row of the bubble.
    expect((screen.getByText(ADVICE).parentElement!.lastElementChild as HTMLElement).textContent).toBe(ADVICE);
    cleanup();
    open(quantWith({}, 'fits'));
    expect(screen.getByText('Model file')).toBeTruthy();   // the bubble really opened
    expect(screen.queryByText(ADVICE)).toBeNull();
  });

  it('hedges the context share and the running-memory total with "up to" only when it is an upper bound', () => {
    open(quantWith({ contextBytesIsUpperBound: true }));
    expect(screen.getByText('up to 4.3 GB')).toBeTruthy();
    expect(screen.getByText(/up to 1\.7/).textContent).toContain('32k');
    cleanup();
    open(quantWith({}));
    expect(screen.getByText('4.3 GB')).toBeTruthy();
    expect(screen.getByText(/includes 1\.7/).textContent).toContain('32k');
    expect(screen.queryByText(/up to/)).toBeNull();
  });
});

// WHY: a verdict like "splits across your graphics chip and memory" on a machine with plenty of graphics memory had no
// way to be checked. Hovering the pill shows the numbers it was decided from, in main's own words for the reason.
describe('the fit pill bubble', () => {
  const GB10 = 1_000_000_000;
  const WHY = 'It needs 95.0 GB and only 88.0 GB is free right now. Closing other apps frees more.';
  const ADVICE = "Lower this model's context length in its Settings to shrink this.";
  const fitWith = (breakdown: Record<string, unknown>): FitEstimate =>
    ({ fit: 'tight', label: 'Will be tight', breakdown: { modelBytes: 1, contextBytes: 1, contextLength: 4096, ...breakdown } }) as FitEstimate;
  const memory = {
    needBytes: 95 * GB10, gpuBytes: 124 * GB10, gpuIsShared: true, freeNowBytes: 88 * GB10,
    loadedBytes: 0, roomBytes: 88 * GB10, totalBytes: 130 * GB10, why: WHY,
  };

  it('shows what the model needs against what the computer has, then main\'s reason and advice, with no row for nothing loaded', () => {
    render(<FitPill fit={fitWith({ memory, advice: ADVICE })} />);
    fireEvent.pointerEnter(screen.getByLabelText(/^Why: /), { pointerType: 'mouse' });
    expect(screen.getByText('95.0 GB')).toBeTruthy();   // what it needs
    expect(screen.getByText('124.0 GB')).toBeTruthy();  // what the graphics chip can borrow
    expect(screen.getByText('130.0 GB')).toBeTruthy();  // the whole computer
    // 88 GB is both "free right now" and "room for this model" here (the chip's figure is larger), so two rows show it.
    expect(screen.getAllByText('88.0 GB')).toHaveLength(2);
    expect(screen.getByText(WHY)).toBeTruthy();
    expect(screen.getByText(ADVICE)).toBeTruthy();
    expect(screen.queryByText(/^0(\.0)? GB$/)).toBeNull(); // nothing loaded: no invented zero to worry about
  });

  it('is a plain pill with no bubble when main sent no memory figures', () => {
    render(<FitPill fit={fitWith({})} />);
    expect(screen.getByText('Will be tight')).toBeTruthy(); // the label main sent
    expect(screen.queryByLabelText(/^Why: /)).toBeNull();
  });
});

describe('a model’s settings dialog', () => {
  beforeAll(() => { shippedPollMs = setModelSettingsPollMs(50); });
  afterAll(() => { setModelSettingsPollMs(shippedPollMs); });

  const settingsWith = (extra: Partial<StoredModelSettings>) => ({ ...SETTINGS, ...extra });
  const LOAD_ERR = /failed to load last time/i;

  it('a failed load shows the engine’s own words first and opens Advanced; a healthy model shows neither', async () => {
    install({}, settingsWith({ lastLoadError: 'error: invalid argument: --tempp' }));
    await openDialog();
    expect(screen.getByText('error: invalid argument: --tempp')).toBeTruthy();
    // WHY first child: the flags box that causes it hides behind Advanced, so a message below it is never read.
    expect((screen.getByTestId('model-settings').firstElementChild as HTMLElement).textContent).toMatch(LOAD_ERR);
    expect(screen.getByLabelText('Extra engine settings')).toBeTruthy();
    cleanup();
    install();
    await openDialog();
    expect(screen.queryByText(LOAD_ERR)).toBeNull();
    expect(screen.queryByLabelText('Extra engine settings')).toBeNull();
  });

  it('the pending-apply line shows while waiting, clears when the change lands, and a new load error arrives, all without closing', async () => {
    const { models } = install({}, settingsWith({ keepLoaded: true, pendingApply: true }));
    await openDialog();
    expect(screen.getByTestId('model-settings-pending')).toBeTruthy();
    // There is no push channel, so the open dialog must re-ask on its own.
    models.settings.mockImplementation(async () => settingsWith({ keepLoaded: true, lastLoadError: 'error: out of memory' }));
    await waitFor(() => expect(screen.queryByTestId('model-settings-pending')).toBeNull(), POLLED);
    await waitFor(() => expect(screen.getByText('error: out of memory')).toBeTruthy(), POLLED);
  });

  it('a read failure does not outlive the next good read, and it never wipes a save failure', async () => {
    let calls = 0;
    let seen!: () => void;
    const sawFailure = new Promise<void>((r) => { seen = r; });
    install({
      settings: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('Could not read this model’s settings.');
        // WHY the gate: a fast poll must not wipe the line before the test has seen it.
        await sawFailure;
        return calls > 2 ? { ...SETTINGS, lastLoadError: 'error: out of memory' } : SETTINGS;
      }),
      setSettings: vi.fn().mockRejectedValue(new Error('Disk is full.')),
    });
    render(<LocalModelRow model={COMPLETE} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByLabelText(/^Settings for /)); });
    await waitFor(() => expect(screen.getByText('Could not read this model’s settings.')).toBeTruthy());
    seen();
    await waitFor(() => expect(screen.queryByText('Could not read this model’s settings.')).toBeNull(), POLLED);
    // A save that FAILS must release the poll (finally), and the user's own failure stays on screen through later reads.
    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    await waitFor(() => expect(screen.getByText('Disk is full.')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('error: out of memory')).toBeTruthy(), POLLED);
    expect(screen.getByText('Disk is full.')).toBeTruthy();
  });

  it('polling never wipes typing, is held off during saves, resumes after, and stops when closed', async () => {
    const { models, saves, reads } = install({}, settingsWith({ contextLength: 8192 }));
    await openDialog();
    const box = screen.getByLabelText('Context length for this model') as HTMLInputElement;
    fireEvent.change(box, { target: { value: '4096' } });
    // settle (negative assertion): a poll tick passes and must not overwrite the draft.
    await new Promise((r) => setTimeout(r, APOLL));
    expect((screen.getByLabelText('Context length for this model') as HTMLInputElement).value).toBe('4096');
    // A poll answer arriving now carries main's value; it must not be drawn over what is being typed.
    await waitFor(() => expect(reads.length).toBeGreaterThan(0), POLLED);
    await settle(() => reads[reads.length - 1].resolve(settingsWith({ contextLength: 8192 })));
    expect((screen.getByLabelText('Context length for this model') as HTMLInputElement).value).toBe('4096');

    // Two saves overlapping: the first finishing does NOT unblock the poll (a count, not a flag).
    const before = () => models.settings.mock.calls.length;
    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    await act(async () => { fireEvent.blur(box); });
    expect(saves).toHaveLength(2);
    const base = before();
    await settle(() => saves[0].resolve({ ...SETTINGS, keepLoaded: true }));
    // settle (negative assertion): the second save is still in the air, so no poll may run.
    await new Promise((r) => setTimeout(r, APOLL));
    expect(before()).toBe(base);
    await settle(() => saves[1].resolve({ ...SETTINGS, keepLoaded: true, contextLength: 4096 }));
    await waitFor(() => expect(before()).toBeGreaterThan(base), POLLED);

    // Closing stops polling and a late answer draws nothing.
    await waitFor(() => expect(reads.length).toBeGreaterThan(0), POLLED);
    const late = reads[reads.length - 1];
    cleanup();
    const after = before();
    await settle(() => late.resolve({ ...SETTINGS, lastLoadError: 'too late' }));
    // settle (negative assertion): a closed dialog polls no more.
    await new Promise((r) => setTimeout(r, APOLL));
    expect(before()).toBe(after);
    expect(screen.queryByText('too late')).toBeNull();
  });

  it('stale answers lose: a read in flight cannot undo a save, and the slower of two reads or saves cannot repaint', async () => {
    const { reads, saves } = install();
    await openDialog();
    await waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2), POLLED);
    // The newer read answers first, then the older one arrives late and is ignored.
    await settle(() => reads[1].resolve({ ...SETTINGS, keepLoaded: true }));
    expect(switchOn()).toBe(true);
    await settle(() => reads[0].resolve({ ...SETTINGS, keepLoaded: false }));
    expect(switchOn()).toBe(true);

    // A read asked before a save carries pre-save values; the toggle must not flip back.
    const inFlight = reads.length;
    await waitFor(() => expect(reads.length).toBeGreaterThan(inFlight), POLLED).catch(() => {});
    const pending = reads[reads.length - 1];
    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    await settle(() => saves[0].resolve({ ...SETTINGS, keepLoaded: false }));
    expect(switchOn()).toBe(false);
    await settle(() => pending.resolve({ ...SETTINGS, keepLoaded: true }));
    expect(switchOn()).toBe(false);

    // Two saves: a slow flags save (main runs the binary) must not repaint over the quick toggle.
    const flags = await openAdvancedFlags();
    await act(async () => { fireEvent.change(flags, { target: { value: '--temp 0.6' } }); fireEvent.blur(flags); });
    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    expect(saves).toHaveLength(3);
    await settle(() => saves[2].resolve({ ...SETTINGS, keepLoaded: true }));
    expect(switchOn()).toBe(true);
    await settle(() => saves[1].resolve({ ...SETTINGS, extraFlags: '--temp 0.6', keepLoaded: false }));
    expect(switchOn()).toBe(true);
  });

  it('refusals: two different ones both show, the same one folds into one, and a fresh attempt clears them', async () => {
    const { saves } = install();
    await openDialog();
    const flags = await openAdvancedFlags();
    await act(async () => { fireEvent.change(flags, { target: { value: '--tempp 0.6' } }); fireEvent.blur(flags); });
    const box = screen.getByLabelText('Context length for this model');
    await act(async () => { fireEvent.change(box, { target: { value: '999999' } }); fireEvent.blur(box); });
    expect(saves).toHaveLength(2);
    // The quick refusal first, then the slow one: with one slot the late one would swallow the early one.
    await settle(() => saves[1].reject(new Error('Context length must be at most 131072 tokens.')));
    await settle(() => saves[0].reject(new Error("error: option '--tempp' not recognized")));
    expect(screen.getByText('Context length must be at most 131072 tokens.')).toBeTruthy();
    expect(screen.getByText("error: option '--tempp' not recognized")).toBeTruthy();

    // A fresh attempt clears what the last said; the same refusal twice is one message.
    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    expect(screen.queryByText("error: option '--tempp' not recognized")).toBeNull();
    await act(async () => { fireEvent.change(flags, { target: { value: '--a' } }); fireEvent.blur(flags); });
    await settle(() => saves[2].reject(new Error('Disk is full.')));
    await settle(() => saves[3].reject(new Error('Disk is full.')));
    expect(screen.getAllByText('Disk is full.')).toHaveLength(1);
  });
});
