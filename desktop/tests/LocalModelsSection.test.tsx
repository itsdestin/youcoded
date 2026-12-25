// @vitest-environment jsdom
// The Local Models list: one row per model, its size bubble and Settings dialog. fireEvent throughout:
// the repo has no @testing-library/user-event.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { SizeLine, FitPill } from '../src/renderer/components/local-model-fit';
import { LocalModelRow } from '../src/renderer/components/LocalModelRow';
import { setModelSettingsPollMs } from '../src/renderer/components/LocalModelSettingsDialog';
import { DEFAULT_MODEL_FIELDS } from '../src/shared/model-manager-types';
import type { DownloadProgress, FitEstimate, InstalledLocalModel, StoredModelSettings } from '../src/shared/model-manager-types';

// The row. The copy asserted is the design-reviewed one: "Pause" stops (bytes are kept), "Delete" removes,
// and the state word is in the coloured band.

function setupModelsMock(overrides: Record<string, any> = {}) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.claude = {
    models: {
      resume: vi.fn().mockResolvedValue({ downloadId: 'd1' }),
      delete: vi.fn().mockResolvedValue(true),
      downloadCancel: vi.fn().mockResolvedValue(true),
      onDownloadProgress: vi.fn().mockReturnValue(() => {}),
      ...overrides,
    },
  };
  return (globalThis as any).window.claude.models;
}

// A real interruption. Sizes count 1000 per unit, as Hugging Face shows them (79.7 of 121.3 GB, 66%).
const unfinished: InstalledLocalModel = {
  id: 'Half-UD-Q4_K_XL-00001-of-00004', sizeBytes: 79_674_559_677,
  quant: 'UD-Q4_K_XL', quantDescription: 'Balanced', parts: 4, status: 'unfinished',
  partsPresent: 2, totalSizeBytes: 121_334_654_784, repo: 'unsloth/Half-GGUF',
};
const untraceable: InstalledLocalModel = {
  ...unfinished, id: 'Old-UD-Q4_K_XL-00001-of-00002', status: 'untraceable',
  totalSizeBytes: null, repo: null, parts: 2, partsPresent: 1,
};
const liveOf = (state: DownloadProgress['state'], extra: Partial<DownloadProgress> = {}): DownloadProgress => ({
  downloadId: 'live-1', repo: 'unsloth/Half-GGUF', quant: 'UD-Q4_K_XL', state,
  receivedBytes: 85_000_000_000, totalBytes: 121_334_654_784, parts: 4, currentPart: 3, ...extra,
});

describe('LocalModelRow', () => {
  beforeEach(() => { setupModelsMock(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('an unfinished row shows an interrupted notice with Resume and Delete inside it, real progress, and resumes by model id', async () => {
    render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    // The shared notice box, not a coloured strip: its options sit INSIDE it
    // (decisions.md "Problem on a list item").
    const notice = screen.getByText('Download interrupted').closest('.rounded-lg.border') as HTMLElement;
    expect(notice.className).toContain('bg-amber-500/10');
    expect(notice.contains(screen.getByText('Resume'))).toBe(true);
    expect(notice.contains(screen.getByText('Delete'))).toBe(true);
    expect(screen.getByText('66% — 79.7 of 121.3 GB')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Resume')); });
    expect(window.claude.models.resume).toHaveBeenCalledWith('Half-UD-Q4_K_XL-00001-of-00004');
  });

  it('a REFUSED resume says why instead of doing nothing visible', async () => {
    const models = setupModelsMock();
    // Electron's wrapper is how a rejected invoke arrives; an already-clean mock could not tell whether it
    // gets stripped.
    models.resume.mockRejectedValue(new Error(
      "Error invoking remote method 'models:resume': Error: Not enough free space: this download needs about 40.0 GB but only 5.0 GB is free.",
    ));
    render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Resume')); });
    // Exact text, anchored at the start: a substring match would still pass with
    // forty characters of Electron machinery in front of it.
    await waitFor(() => expect(screen.getByText(
      'Not enough free space: this download needs about 40.0 GB but only 5.0 GB is free.',
    )).toBeTruthy());
  });

  // Over the remote link the host may have no engine wired yet and answers both with nothing: no developer
  // text, no endless spinner.
  it('says so plainly when the engine is not ready to READ a model\u2019s settings', async () => {
    setupModelsMock({ settings: vi.fn().mockResolvedValue(null) });
    render(<LocalModelRow model={{ ...unfinished, status: 'complete' }} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Settings')); });
    // Not "Cannot read properties of null (reading 'contextLength')".
    await waitFor(() => expect(screen.getByText(
      'This model\u2019s settings are not available yet. Try again in a moment.',
    )).toBeTruthy());
    expect(screen.queryByText(/Cannot read properties/)).toBeNull();
  });

  it('says so plainly when the engine is not ready to SAVE, instead of blanking the dialog', async () => {
    const ready = { ...DEFAULT_MODEL_FIELDS, memoryWarningDismissed: null };
    setupModelsMock({
      settings: vi.fn().mockResolvedValue(ready),
      setSettings: vi.fn().mockResolvedValue(null),
    });
    render(<LocalModelRow model={{ ...unfinished, status: 'complete' }} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Settings')); });
    await waitFor(() => expect(screen.getByLabelText('Keep loaded')).toBeTruthy());

    await act(async () => { fireEvent.click(screen.getByLabelText('Keep loaded')); });
    await act(async () => { fireEvent.click(screen.getByText('Apply')); });

    await waitFor(() => expect(screen.getByText(
      'That did not save \u2014 the engine is not ready yet. Try again in a moment.',
    )).toBeTruthy());
    // The dialog is still a dialog, not "Loading settings…" for ever.
    expect(screen.queryByText('Loading settings…')).toBeNull();
    expect(screen.getByLabelText('Keep loaded')).toBeTruthy();
  });

  it('a refused ADD VISION shows the reason without Electron\u2019s wrapper', async () => {
    const models = setupModelsMock({
      addVision: vi.fn().mockRejectedValue(new Error(
        "Error invoking remote method 'models:add-vision': Error: The model is still busy \u2014 try again in a moment.",
      )),
    });
    render(<LocalModelRow model={{ ...unfinished, status: 'complete', vision: 'available' }} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Add vision')); });
    expect(models.addVision).toHaveBeenCalledWith(unfinished.id);
    await waitFor(() => expect(screen.getByText(
      'The model is still busy \u2014 try again in a moment.',
    )).toBeTruthy());
  });

  it("a download that FAILED after it started shows the downloader's own message", () => {
    // resume() returns as soon as the download starts; an HTTP error or an
    // integrity failure arrives later as an 'error' progress event. This row is
    // the only place that message reaches the user.
    render(<LocalModelRow model={unfinished}
      progress={liveOf('error', { message: 'Hugging Face responded with HTTP 503.' })}
      onRefresh={async () => {}} />);
    expect(screen.getByText('Hugging Face responded with HTTP 503.')).toBeTruthy();
    expect(screen.getByText('Resume')).toBeTruthy();   // and it can be tried again
  });

  it('a live download shows a progress bar and Pause in place of Resume and Delete', () => {
    render(<LocalModelRow model={unfinished} progress={liveOf('downloading')} onRefresh={async () => {}} />);
    // The progress line carries the state word (the coloured band is gone).
    expect(screen.getByText('Downloading · 70% — 85.0 of 121.3 GB · part 3 of 4')).toBeTruthy();
    expect(screen.getByLabelText('Download progress')).toBeTruthy();
    expect(screen.queryByText('Resume')).toBeNull();
    // No Delete while bytes move: beside Pause it is one slip from losing 74 GB.
    expect(screen.queryByText('Delete')).toBeNull();
    expect(screen.getByText('Pause')).toBeTruthy();
  });

  it('an untraceable row offers no Resume, shows no percentage, and says what to do', () => {
    render(<LocalModelRow model={untraceable} onRefresh={async () => {}} />);
    expect(screen.queryByText('Resume')).toBeNull();
    expect(screen.queryByText(/%/)).toBeNull();      // no total on disk = no honest percentage
    expect(screen.getByText('79.7 GB downloaded')).toBeTruthy();
    // A danger notice inside the card says what to do, in plain grey text, with
    // Delete inside it — no red strip, no explanation hidden behind an (i).
    const notice = screen.getByText('Damaged download').closest('.rounded-lg.border') as HTMLElement;
    expect(notice.className).toContain('bg-destructive/10');
    expect(notice.textContent).toMatch(/Find the model in search and download\s+it again/);
    expect(notice.contains(screen.getByText('Delete'))).toBe(true);
  });

  it('the delete confirmation names the real number of bytes at stake', async () => {
    render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Delete')); });
    expect(screen.getByText(/Delete 79\.7 GB\? This removes every downloaded piece/)).toBeTruthy();
  });

  it('deleting cancels first and waits for the cancelled event when the stream still shows it live', async () => {
    // Removing the .partial under an open write stream races. Delete is hidden while live, so the way in is a
    // stale stream: confirm on a stopped row, then a progress event lands before the press.
    const models = setupModelsMock();
    const order: string[] = [];
    let emit: ((p: DownloadProgress) => void) | null = null;
    models.onDownloadProgress.mockImplementation((cb: (p: DownloadProgress) => void) => { emit = cb; return () => {}; });
    models.downloadCancel.mockImplementation(async () => {
      order.push('cancel');
      emit?.(liveOf('cancelled'));
      return true;
    });
    models.delete.mockImplementation(async () => { order.push('delete'); return true; });

    const { rerender } = render(<LocalModelRow model={unfinished} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Delete')); });
    rerender(<LocalModelRow model={unfinished} progress={liveOf('downloading')} onRefresh={async () => {}} />);
    await act(async () => { fireEvent.click(screen.getByText('Delete download')); });
    await waitFor(() => expect(order).toEqual(['cancel', 'delete']));
  });
});

// Fields main computes that the row must draw (nothing else notices if they are dropped). Each comes in a
// pair: present when set, ABSENT (not zero) when missing.

// The exact sentence the contract signs off (R8). It is written ONCE, in
// fit-estimator.ts; the renderer only passes it through. Hard-coded here so a
// reworded estimator has to come past this test.
const ADVICE = "Lower this model's context length in its Settings to shrink this.";

// A 4B-class model at the engine's 32k default: 2.4 GB of weights, 1.6 GB of
// context memory.
const MODEL_BYTES = 2_580_000_000;
const CONTEXT_BYTES = 1_744_830_464;

function quantWith(breakdown: Partial<NonNullable<FitEstimate['breakdown']>>, fit: FitEstimate['fit'] = 'tight') {
  return {
    totalSizeBytes: MODEL_BYTES,
    quant: 'UD-Q4_K_XL',
    fit: {
      fit,
      label: 'Will be tight — close other apps first',
      breakdown: { modelBytes: MODEL_BYTES, contextBytes: CONTEXT_BYTES, contextLength: 32768, ...breakdown },
    } as FitEstimate,
  };
}

/** Hover with a mouse to open the breakdown bubble: it ignores the phantom mouse events after a tap. */
function openBubble() {
  fireEvent.pointerEnter(screen.getByLabelText(/is made of$/), { pointerType: 'mouse' });
}

// The dialog's own poll interval shortened, read from the value the dialog uses.
let shippedPollMs = 0;
/** Comfortably longer than one poll tick, so "nothing happened" means the poll
 *  really did get its chance and chose not to act. */
const APOLL = 250;
/** Waiting on something the poll must eventually do. Generous next to a 50 ms
 *  interval, so a loaded machine cannot fail a correct guard. */
const POLLED = { timeout: 3_000, interval: 20 } as const;

// ── A model's own Settings dialog ────────────────────────────────────────────

const COMPLETE: InstalledLocalModel = {
  id: 'gemma-4-E4B-it-UD-Q4_K_XL', sizeBytes: MODEL_BYTES,
  quant: 'UD-Q4_K_XL', quantDescription: 'Balanced', parts: 1, status: 'complete',
  partsPresent: 1, totalSizeBytes: MODEL_BYTES, repo: 'unsloth/gemma-4-E4B-it-GGUF',
};

const SETTINGS: StoredModelSettings = { ...DEFAULT_MODEL_FIELDS, memoryWarningDismissed: null };

/** A models API whose reads and saves resolve only when the test says so, so the
 *  order two answers come back in can be driven deliberately. */
function deferredModels(firstRead: StoredModelSettings) {
  const reads: Array<{ resolve: (v: StoredModelSettings) => void; reject: (e: unknown) => void }> = [];
  const saves: Array<{ resolve: (v: StoredModelSettings) => void; reject: (e: unknown) => void }> = [];
  let readCount = 0;
  const models = {
    settings: vi.fn(() => {
      readCount += 1;
      // The first read resolves at once so the dialog can open; every later one
      // is held for the test.
      if (readCount === 1) return Promise.resolve(firstRead);
      return new Promise<StoredModelSettings>((resolve, reject) => { reads.push({ resolve, reject }); });
    }),
    setSettings: vi.fn(() => new Promise<StoredModelSettings>((resolve, reject) => { saves.push({ resolve, reject }); })),
    delete: vi.fn().mockResolvedValue(true),
    downloadCancel: vi.fn().mockResolvedValue(true),
    onDownloadProgress: vi.fn().mockReturnValue(() => {}),
  };
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.claude = { models };
  return { models, reads, saves };
}

/** Open the dialog on a row whose models API is already installed. */
async function openDialog() {
  render(<LocalModelRow model={COMPLETE} onRefresh={async () => {}} />);
  await act(async () => { fireEvent.click(screen.getByLabelText(/^Settings for /)); });
  await waitFor(() => expect(screen.getByText('Context length')).toBeTruthy());
}

/** Mount the row and open its Settings dialog. `later` is what fetches answer once the returned `land()`
 *  is called: a gate, because with a 50 ms poll a second fetch could land before the BEFORE check. */
async function openSettings(settings: StoredModelSettings, later?: StoredModelSettings, extra: Record<string, unknown> = {}): Promise<() => void> {
  (globalThis as any).window = (globalThis as any).window ?? {};
  let landed = false;
  (globalThis as any).window.claude = {
    models: {
      settings: vi.fn(async () => (later && landed ? later : settings)),
      setSettings: vi.fn().mockResolvedValue(settings),
      delete: vi.fn().mockResolvedValue(true),
      downloadCancel: vi.fn().mockResolvedValue(true),
      onDownloadProgress: vi.fn().mockReturnValue(() => {}),
      ...extra,
    },
  };
  render(<LocalModelRow model={COMPLETE} onRefresh={async () => {}} />);
  await act(async () => { fireEvent.click(screen.getByLabelText(/^Settings for /)); });
  // The dialog fetches asynchronously; nothing below is meaningful until the
  // settings have landed and the rows exist.
  await waitFor(() => expect(screen.getByText('Context length')).toBeTruthy());
  return () => { landed = true; };
}

// The opening words of the load-error sentence; the engine's words follow in their own span.
const LOAD_ERROR_TITLE = /This model failed to load last time/;

describe('fields main computes', () => {
  beforeAll(() => { shippedPollMs = setModelSettingsPollMs(50); });
  afterAll(() => { setModelSettingsPollMs(shippedPollMs); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  describe('the size breakdown bubble', () => {
    it('R8: ends with the estimator’s advice when the verdict carries one', () => {
      render(<SizeLine q={quantWith({ advice: ADVICE })} />);
      openBubble();
      expect(screen.getByText(ADVICE)).toBeTruthy();
    });

    it('R8: the advice is the LAST thing in the bubble', () => {
      // The contract says the bubble "ends with" it. Moved above the memory
      // figure, every other assertion in this file still passed.
      render(<SizeLine q={quantWith({ advice: ADVICE })} />);
      openBubble();
      const rows = screen.getByText(ADVICE).parentElement as HTMLElement;
      expect((rows.lastElementChild as HTMLElement).textContent).toBe(ADVICE);
    });

    it('hedges the RUNNING-MEMORY total too, not just the small print', () => {
      // 2.4 GB of weights + 1.6 GB of context = 4.0 GB. The total contains the
      // estimated term, so stating it exactly is the same fake precision one line
      // lower down — and the total is the number a user actually decides on.
      render(<SizeLine q={quantWith({ contextBytesIsUpperBound: true })} />);
      openBubble();
      expect(screen.getByText('up to 4.3 GB')).toBeTruthy();
      cleanup();
      render(<SizeLine q={quantWith({})} />);
      openBubble();
      expect(screen.getByText('4.3 GB')).toBeTruthy();
    });

    it('R8: has NO advice line when the estimator sent none', () => {
      render(<SizeLine q={quantWith({}, 'fits')} />);
      openBubble();
      // The bubble really is open — otherwise "no advice" would pass for a bubble
      // that never rendered anything at all.
      expect(screen.getByText('Model file')).toBeTruthy();
      expect(screen.queryByText(ADVICE)).toBeNull();
    });

    it('says "up to" for the context share when it is an upper bound', () => {
      render(<SizeLine q={quantWith({ contextBytesIsUpperBound: true })} />);
      openBubble();
      expect(screen.getByText('includes up to 1.7 GB for a 32k context')).toBeTruthy();
    });

    it('states the context share exactly when it is a reading', () => {
      render(<SizeLine q={quantWith({})} />);
      openBubble();
      expect(screen.getByText('includes 1.7 GB for a 32k context')).toBeTruthy();
      expect(screen.queryByText(/up to/)).toBeNull();
    });
  });

  describe('the fit pill bubble', () => {
    const GB10 = 1_000_000_000;
    const memory = {
      needBytes: 95 * GB10, gpuBytes: 124 * GB10, gpuIsShared: true, freeNowBytes: 88 * GB10,
      loadedBytes: 0, roomBytes: 88 * GB10, totalBytes: 130 * GB10,
      why: 'It needs 95.0 GB and only 88.0 GB is free right now. Closing other apps frees more.',
    };
    const openPill = () => fireEvent.pointerEnter(screen.getByLabelText(/^Why: /), { pointerType: 'mouse' });

    it('shows what the model needs against what the computer has, and main’s reason', () => {
      render(<FitPill fit={quantWith({ memory, advice: ADVICE }).fit} />);
      openPill();
      expect(screen.getByText('This model needs')).toBeTruthy();
      expect(screen.getByText('95.0 GB')).toBeTruthy();
      expect(screen.getByText('Graphics chip can borrow')).toBeTruthy();
      // The room the sentence quotes (smaller than the chip's figure) has its own row.
      expect(screen.getByText('Room for this model now')).toBeTruthy();
      expect(screen.getByText('124.0 GB')).toBeTruthy();
      expect(screen.getByText('Free right now')).toBeTruthy();
      expect(screen.getAllByText('88.0 GB')).toHaveLength(2);
      expect(screen.getByText(memory.why)).toBeTruthy();
      expect(screen.getByText(ADVICE)).toBeTruthy();
      // Nothing loaded → no "held by models" row inventing a zero to worry about.
      expect(screen.queryByText(/already loaded/)).toBeNull();
    });

    it('is a plain pill with no bubble when main sent no memory figures', () => {
      render(<FitPill fit={quantWith({}).fit} />);
      expect(screen.getByText('Will be tight — close other apps first')).toBeTruthy();
      expect(screen.queryByLabelText(/^Why: /)).toBeNull();
    });
  });

  describe('a model’s settings dialog', () => {
    const flip = async (label: string) => { await act(async () => { fireEvent.click(screen.getByLabelText(label)); }); };
    const press = async (text: string) => { await act(async () => { fireEvent.click(screen.getByText(text)); }); };

    it('shows why the model last failed to load, in the ENGINE’S own words', async () => {
      await openSettings({ ...SETTINGS, lastLoadError: 'error: invalid argument: --tempp' });
      // "last time": main clears this only on a SUCCESSFUL load, so the box must not claim the model is broken now.
      expect(screen.getByText(LOAD_ERROR_TITLE)).toBeTruthy();
      const line = screen.getByText('error: invalid argument: --tempp');
      // Engine errors carry long unbroken paths; without this they overflow the dialog.
      expect(line.className).toContain('break-words');
      // No change is on record, so nothing is blamed and nothing is offered to undo.
      expect(screen.queryByText('Undo the change')).toBeNull();
    });

    it('the load-error box is the FIRST thing in the dialog', async () => {
      await openSettings({ ...SETTINGS, lastLoadError: 'error: invalid argument: --tempp' });
      const first = screen.getByTestId('model-settings').firstElementChild as HTMLElement;
      expect(first.textContent).toMatch(LOAD_ERROR_TITLE);
    });

    it('a model that stopped loading after a change names the change and undoes it in one press', async () => {
      const undo = vi.fn().mockResolvedValue(SETTINGS);
      await openSettings({
        ...SETTINGS, gpuLayers: 999, lastLoadError: 'out of device memory',
        lastChange: { at: 1, before: { gpuLayers: 'auto' } },
      }, undefined, { undoLastChange: undo });
      expect(screen.getByText('This model stopped loading after your last change')).toBeTruthy();
      expect(screen.getByText(/You changed Layers on graphics chip from Auto to All\./)).toBeTruthy();
      expect(screen.getByText('out of device memory')).toBeTruthy();
      await press('Undo the change');
      expect(undo).toHaveBeenCalledWith(COMPLETE.id);
      await waitFor(() => expect(screen.queryByText('out of device memory')).toBeNull());
    });

    it('shows no load-error box when the model has not failed', async () => {
      await openSettings(SETTINGS);
      expect(screen.queryByText(LOAD_ERROR_TITLE)).toBeNull();
    });

    it('says a saved change waits for the reply on screen', async () => {
      await openSettings({ ...SETTINGS, keepLoaded: true, pendingApply: true });
      expect(screen.getByText('Applies after the current reply.')).toBeTruthy();
    });

    it('says nothing about waiting once the change is in force', async () => {
      await openSettings({ ...SETTINGS, keepLoaded: true });
      expect(screen.queryByText('Applies after the current reply.')).toBeNull();
    });

    it('the waiting line CLEARS once the change lands, without closing the dialog', async () => {
      // There is no push channel for per-model settings, so the dialog re-asks.
      const land = await openSettings({ ...SETTINGS, keepLoaded: true, pendingApply: true }, { ...SETTINGS, keepLoaded: true });
      expect(screen.getByText('Applies after the current reply.')).toBeTruthy();
      land();
      await waitFor(() => expect(screen.queryByText('Applies after the current reply.')).toBeNull(), POLLED);
    });

    it('nothing is saved until Apply, which sends only what changed in ONE call', async () => {
      await openSettings(SETTINGS);
      expect(screen.queryByTestId('settings-apply-line')).toBeNull();
      await flip('Keep loaded');
      fireEvent.change(screen.getByLabelText('Extra engine flags'), { target: { value: '--mlock' } });
      expect(window.claude.models.setSettings).not.toHaveBeenCalled();
      expect(screen.getByText('2 changes waiting.')).toBeTruthy();
      await press('Apply');
      expect(window.claude.models.setSettings).toHaveBeenCalledTimes(1);
      expect(window.claude.models.setSettings).toHaveBeenCalledWith(COMPLETE.id, { keepLoaded: true, extraFlags: '--mlock' });
    });

    it('a value put back by hand is no longer a change', async () => {
      await openSettings(SETTINGS);
      await flip('Keep loaded');
      expect(screen.getByText('1 change waiting.')).toBeTruthy();
      await flip('Keep loaded');
      expect(screen.queryByTestId('settings-apply-line')).toBeNull();
    });

    it('Discard puts every value back and sends nothing', async () => {
      await openSettings(SETTINGS);
      await flip('Keep loaded');
      await press('Discard');
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByTestId('settings-apply-line')).toBeNull();
      expect(window.claude.models.setSettings).not.toHaveBeenCalled();
    });

    it('marks a value that is off its default, and the arrow beside it returns it', async () => {
      await openSettings({ ...SETTINGS, keepLoaded: true });
      expect(screen.getAllByLabelText('Changed from default')).toHaveLength(1);
      await flip('Reset keep loaded to off');
      expect(screen.queryByLabelText('Changed from default')).toBeNull();
      // Going back to the default is itself a change until it is applied.
      expect(screen.getByText('1 change waiting.')).toBeTruthy();
    });

    it('each context choice says the memory it needs, as "up to" when that is only a ceiling', async () => {
      const facts = (isUpperBound: boolean) => ({
        settingsFacts: vi.fn().mockResolvedValue({
          layerCount: 41, maxContext: 262144, hasExperts: false, canDraftAhead: false, defaultDraftAhead: 2,
          own: { temperature: 0.8, topK: 40, topP: 0.95, minP: 0.05, repeatPenalty: 1 },
          contextMemory: { bytes: { 131072: 8_800_000_000 }, isUpperBound },
        }),
      });
      await openSettings({ ...SETTINGS, contextLength: 131072 }, undefined, facts(false));
      await waitFor(() => expect(screen.getByLabelText('Context length for this model').textContent).toContain('128k \u00b7 about 8.8 GB'));
      cleanup();
      await openSettings({ ...SETTINGS, contextLength: 131072 }, undefined, facts(true));
      await waitFor(() => expect(screen.getByLabelText('Context length for this model').textContent).toContain('128k \u00b7 up to 8.8 GB'));
    });

    it('the speed test is off while changes wait, so it never measures the old settings', async () => {
      await openSettings(SETTINGS, undefined, { speedTest: vi.fn() });
      expect((screen.getByText('Run test').closest('button') as HTMLButtonElement).disabled).toBe(false);
      await flip('Keep loaded');
      expect((screen.getByText('Run test').closest('button') as HTMLButtonElement).disabled).toBe(true);
    });

    it('closing with changes waiting asks first, and Keep editing loses nothing', async () => {
      await openSettings(SETTINGS);
      await flip('Keep loaded');
      await flip('Close Model settings');
      expect(screen.getByText('Changes not applied')).toBeTruthy();
      await press('Keep editing');
      expect(screen.queryByText('Changes not applied')).toBeNull();
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('true');
      expect(window.claude.models.setSettings).not.toHaveBeenCalled();
    });

    it('re-asking main never wipes what the user is halfway through typing', async () => {
      await openSettings({ ...SETTINGS, pendingApply: true });
      fireEvent.change(screen.getByLabelText('Top-p'), { target: { value: '0.25' } });
      // settle (negative assertion): a poll tick passes and must not overwrite the draft.
      await new Promise((r) => setTimeout(r, APOLL));
      expect((screen.getByLabelText('Top-p') as HTMLInputElement).value).toBe('0.25');
    });

    it('a number outside its range is never sent, not even the part typed on the way to it', async () => {
      await openSettings(SETTINGS);
      const box = screen.getByLabelText('Top-k');
      // Typed a key at a time: "25" is in range, "250" is not.
      fireEvent.change(box, { target: { value: '2' } });
      fireEvent.change(box, { target: { value: '25' } });
      fireEvent.change(box, { target: { value: '250' } });
      expect(screen.getByText('Use a whole number from 0 to 200.')).toBeTruthy();
      expect(screen.getByText('Fix the number marked in red first.')).toBeTruthy();
      expect((screen.getByText('Apply').closest('button') as HTMLButtonElement).disabled).toBe(true);
      await flip('Keep loaded');
      expect((screen.getByText('Apply').closest('button') as HTMLButtonElement).disabled).toBe(true);
      // Fixed, it goes with everything else.
      fireEvent.change(box, { target: { value: '40' } });
      await press('Apply');
      expect(window.claude.models.setSettings).toHaveBeenCalledWith(COMPLETE.id, { topK: 40, keepLoaded: true });
    });

    it('a half-typed number is wrong, not a silent return to the default', async () => {
      await openSettings({ ...SETTINGS, topK: 40 });
      fireEvent.change(screen.getByLabelText('Top-k'), { target: { value: '4-' } });
      expect(screen.getByText('Use a whole number from 0 to 200.')).toBeTruthy();
      expect(window.claude.models.setSettings).not.toHaveBeenCalled();
    });

    it('the window can be closed while a speed test runs', async () => {
      await openSettings(SETTINGS, undefined, { speedTest: vi.fn(() => new Promise(() => {})) });
      await press('Run test');
      expect(screen.getByText('Testing…')).toBeTruthy();
      await flip('Close Model settings');
      expect(screen.queryByTestId('model-settings')).toBeNull();
    });

    it('a read already IN FLIGHT cannot undo what was just applied', async () => {
      const { reads, saves } = deferredModels({ ...SETTINGS, keepLoaded: false });
      await openDialog();
      await waitFor(() => expect(reads.length).toBeGreaterThan(0), POLLED);
      await flip('Keep loaded');
      await press('Apply');
      await act(async () => { saves[0].resolve({ ...SETTINGS, keepLoaded: true }); await Promise.resolve(); });
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('true');
      // Now the stale answer lands. It must be thrown away, not drawn.
      await act(async () => { reads[0].resolve({ ...SETTINGS, keepLoaded: false }); await Promise.resolve(); });
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('true');
    });

    it('two reads in the air, and the SLOWER one cannot win by finishing last', async () => {
      const { reads } = deferredModels({ ...SETTINGS, keepLoaded: false });
      await openDialog();
      await waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2), POLLED);
      await act(async () => { reads[1].resolve({ ...SETTINGS, keepLoaded: true }); await Promise.resolve(); });
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('true');
      await act(async () => { reads[0].resolve({ ...SETTINGS, keepLoaded: false }); await Promise.resolve(); });
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('true');
    });

    it('one failed read does not leave a red line under a working dialog', async () => {
      // Later reads wait until the test has SEEN the failure, or the 50 ms poll wipes it first.
      let calls = 0;
      let seen!: () => void;
      const sawFailure = new Promise<void>((r) => { seen = r; });
      (globalThis as any).window = (globalThis as any).window ?? {};
      (globalThis as any).window.claude = {
        models: {
          settings: vi.fn(async () => {
            calls += 1;
            if (calls === 1) throw new Error('Could not read this model’s settings.');
            await sawFailure;
            return SETTINGS;
          }),
          setSettings: vi.fn().mockResolvedValue(SETTINGS),
          delete: vi.fn().mockResolvedValue(true),
          downloadCancel: vi.fn().mockResolvedValue(true),
          onDownloadProgress: vi.fn().mockReturnValue(() => {}),
        },
      };
      render(<LocalModelRow model={COMPLETE} onRefresh={async () => {}} />);
      await act(async () => { fireEvent.click(screen.getByLabelText(/^Settings for /)); });
      await waitFor(() => expect(screen.getByText('Could not read this model’s settings.')).toBeTruthy());
      seen();
      await waitFor(() => expect(screen.queryByText('Could not read this model’s settings.')).toBeNull(), POLLED);
      expect(screen.getByText('Context length')).toBeTruthy();
    });

    it('a REFUSED Apply says so in the engine’s words, keeps the user’s changes and keeps the dialog live', async () => {
      let calls = 0;
      (globalThis as any).window = (globalThis as any).window ?? {};
      (globalThis as any).window.claude = {
        models: {
          settings: vi.fn(async () => { calls += 1; return calls > 1 ? { ...SETTINGS, lastLoadError: 'error: out of memory' } : SETTINGS; }),
          setSettings: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'models:set-settings': Error: error: invalid argument: --mlockk")),
          delete: vi.fn().mockResolvedValue(true),
          downloadCancel: vi.fn().mockResolvedValue(true),
          onDownloadProgress: vi.fn().mockReturnValue(() => {}),
        },
      };
      await openDialog();
      await flip('Keep loaded');
      await press('Apply');
      await waitFor(() => expect(screen.getByText('error: invalid argument: --mlockk')).toBeTruthy());
      expect(screen.getByText('Nothing was changed')).toBeTruthy();
      // What the user set is still set, and still waiting.
      expect(screen.getByLabelText('Keep loaded').getAttribute('aria-checked')).toBe('true');
      expect(screen.getByText('1 change waiting.')).toBeTruthy();
      // The poll is released in a `finally`: a failed save must not stop it for good.
      await waitFor(() => expect(screen.getByText('error: out of memory')).toBeTruthy(), POLLED);
      expect(screen.getByText('error: invalid argument: --mlockk')).toBeTruthy();
    });

    it('while the engine checks a change both buttons are off and no read is asked for', async () => {
      const { models, saves, reads } = deferredModels({ ...SETTINGS, keepLoaded: false });
      await openDialog();
      await flip('Keep loaded');
      const before = models.settings.mock.calls.length;
      await press('Apply');
      expect(screen.getByText('Checking with the engine…')).toBeTruthy();
      expect((screen.getByText('Apply').closest('button') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByText('Discard').closest('button') as HTMLButtonElement).disabled).toBe(true);
      // settle (negative assertion): a poll tick passes with no re-read while the save is in the air.
      await new Promise((r) => setTimeout(r, APOLL));
      expect(models.settings.mock.calls.length).toBeLessThanOrEqual(before + 1);
      const during = models.settings.mock.calls.length;
      await act(async () => { saves[0].resolve({ ...SETTINGS, keepLoaded: true }); await Promise.resolve(); });
      await waitFor(() => expect(models.settings.mock.calls.length).toBeGreaterThan(during), POLLED);
      expect(reads.length).toBeGreaterThan(0);
    });

    it('a fresh attempt clears what the last one said', async () => {
      const { saves } = deferredModels(SETTINGS);
      await openDialog();
      await flip('Keep loaded');
      await press('Apply');
      await act(async () => { saves[0].reject(new Error('Disk is full.')); await Promise.resolve(); });
      expect(screen.getByText('Disk is full.')).toBeTruthy();
      await press('Apply');
      expect(screen.queryByText('Disk is full.')).toBeNull();
    });

    it('closing the dialog stops the polling, and a late answer changes nothing', async () => {
      const { reads, models } = deferredModels(SETTINGS);
      await openDialog();
      await waitFor(() => expect(reads.length).toBeGreaterThan(0), POLLED);
      cleanup();
      const after = models.settings.mock.calls.length;
      await act(async () => { reads[0].resolve({ ...SETTINGS, lastLoadError: 'too late' }); await Promise.resolve(); });
      // settle (negative assertion): a closed dialog polls no more.
      await new Promise((r) => setTimeout(r, APOLL));
      expect(models.settings.mock.calls.length).toBe(after);
      expect(screen.queryByText('too late')).toBeNull();
    });

    it('a load error that arrives while the dialog is open reaches the user', async () => {
      const land = await openSettings(SETTINGS, { ...SETTINGS, lastLoadError: 'error: out of memory' });
      expect(screen.queryByText(LOAD_ERROR_TITLE)).toBeNull();
      land();
      await waitFor(() => expect(screen.getByText('error: out of memory')).toBeTruthy(), POLLED);
    });
  });
});
