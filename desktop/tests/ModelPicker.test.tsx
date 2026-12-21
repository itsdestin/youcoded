// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react';
import ModelPicker, { type ModelChoice } from '../src/renderer/components/model/ModelPicker';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

// ── A failed provider load ───────────────────────────────────────────────────
/**
 * "You have not set up any model providers" means none are set up — not that the list
 * could not be read.
 *
 * Error inventory 2026-09-10, false message 9. ModelPicker loads providers and the model
 * catalog with `.catch(() => [])` on each call, so a failed load produced no rows,
 * `anyPickable` went false, and a native-only picker (a native session's model dialog,
 * Resume options) told someone with providers configured that they had none — and
 * offered "Add provider" for things they already had. A remote timeout reaches this too.
 * Pickers that include Claude were spared only because Claude rows survive a failed load.
 */
describe('ModelPicker — a failed provider load is not "no providers set up"', () => {
  function bridge(list: ReturnType<typeof vi.fn>, catalog: ReturnType<typeof vi.fn>) {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // the computer's window: native models can run here
      providers: { list, catalog },
      models: { onDownloadProgress: () => () => {} },
    };
  }

  const openPanel = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
  };

  beforeEach(() => { (globalThis as any).window = (globalThis as any).window ?? {}; });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  it('a provider list that failed says it could not load, with Retry', async () => {
    bridge(
      vi.fn().mockRejectedValue(new Error("Error invoking remote method 'providers:list': Error: config unreadable")),
      vi.fn().mockResolvedValue([]),
    );
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();

    expect(await screen.findByText(/couldn.t load your models/i)).toBeInTheDocument();
    expect(screen.queryByText('You have not set up any model providers.')).toBeNull();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a catalog that failed says so too', async () => {
    bridge(
      vi.fn().mockResolvedValue([{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }]),
      vi.fn().mockRejectedValue(new Error('Request providers:catalog timed out')),
    );
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();

    expect(await screen.findByText(/couldn.t load your models/i)).toBeInTheDocument();
    expect(screen.queryByText('You have not set up any model providers.')).toBeNull();
  });

  // iPhone sweep F-5: setup finished offline saved the key but the catalogue could not load.
  it('a saved provider whose models are not loaded yet says so, never "none set up"', async () => {
    bridge(
      vi.fn().mockResolvedValue([{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }]),
      vi.fn().mockResolvedValue([]),
    );
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();

    expect(await screen.findByText(/provider is saved, but its list of models could not be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText('You have not set up any model providers.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('Retry loads again, and a real empty result may then say none are set up', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('not readable')).mockResolvedValue([]);
    bridge(list, vi.fn().mockResolvedValue([]));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('You have not set up any model providers.')).toBeInTheDocument();
  });

  // The first load runs with the panel closed, and only an open re-asked — so a read lost
  // during a phone's drop left the list empty until the panel was opened.
  it('a remote reconnect loads again with the panel closed', async () => {
    const { REMOTE_RECONNECTED_EVENT } = await import('../src/renderer/remote-events');
    const list = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValue([]);
    bridge(list, vi.fn().mockResolvedValue([]));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await openPanel();
    expect(await screen.findByText('You have not set up any model providers.')).toBeInTheDocument();
  });
});

// ── The list catches up after a download ─────────────────────────────────────
// WHAT DESTIN DID (2026-09-06): opened the new-session menu, went off and set up
// a local model, came back to the STILL-OPEN menu and searched for it. Nothing.
// "the model list doesn't refresh unless i close that new session menu and
// re-open it." The fetch ran once when the picker mounted and never again, so
// the list was a snapshot of whatever existed when the screen was built.
//
// NOT `engine.onModelsChanged`. That channel is declared in the preload and in
// shared/types.ts, the renderer can subscribe to it, and NOTHING in the main
// process ever sends it:
//   $ rg -n "ENGINE_MODELS_CHANGED" src/
//   src/shared/types.ts:1833  src/main/preload.ts:385  src/main/preload.ts:1395-1396
// (a declaration and a listener, no sender). Even wired up it only fires while
// the engine PROCESS is running, and the engine is not running while you are
// downloading a model — it starts on your first message. The download-progress
// push, which the Local Models screen already uses, is the signal that actually
// fires at the moment the list changes.
describe('list refresh after a download', () => {
  const BEFORE = [{ id: 'gpt-5', providerId: 'openrouter', label: 'GPT-5' }];
  const AFTER = [...BEFORE, { id: 'Qwen3.5-9B-UD-Q4_K_XL', providerId: 'local', label: 'Qwen3.5 9B' }];

  let catalogRows: any[];
  let subscribers: Array<(p: any) => void>;
  let unsubscribes: number;

  function bridge() {
    subscribers = [];
    unsubscribes = 0;
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: {
        list: vi.fn(async () => [
          { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true },
          { id: 'local', type: 'local-engine', label: 'Local', ready: true },
        ]),
        catalog: vi.fn(async () => catalogRows),
      },
      models: {
        onDownloadProgress: (cb: (p: any) => void) => {
          subscribers.push(cb);
          return () => { unsubscribes += 1; subscribers = subscribers.filter((s) => s !== cb); };
        },
      },
    };
  }

  const openPanel = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    return screen.findByPlaceholderText('Search all models…');
  };
  const search = (q: string) => fireEvent.change(screen.getByPlaceholderText('Search all models…'), { target: { value: q } });

  beforeEach(() => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    catalogRows = BEFORE;
    bridge();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  describe('ModelPicker keeps its list current', () => {
    it("a model downloaded while the menu is OPEN shows up without closing it — Destin's case", async () => {
      render(<ModelPicker value={null} onSelect={() => {}} />);
      const field = await openPanel();
      expect(field).toBeTruthy();
      search('Qwen');
      await waitFor(() => expect(screen.queryByText(/Qwen3.5 9B/)).toBeNull());

      // The download finishes somewhere else in the app, with this menu still open.
      catalogRows = AFTER;
      expect(subscribers.length, 'the picker is listening at all').toBeGreaterThan(0);
      subscribers.forEach((cb) => cb({ downloadId: 'd1', state: 'done' }));

      await waitFor(() => expect(screen.getByText(/Qwen3.5 9B/)).toBeTruthy());
    });

    it('a download still in progress does NOT refetch — only a finished one does', async () => {
      render(<ModelPicker value={null} onSelect={() => {}} />);
      await openPanel();
      await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBeGreaterThan(0));
      const before = (window.claude.providers.catalog as any).mock.calls.length;
      subscribers.forEach((cb) => cb({ downloadId: 'd1', state: 'downloading' }));
      subscribers.forEach((cb) => cb({ downloadId: 'd1', state: 'verifying' }));
      // settle (negative assertion): no refetch may follow the download states.
      await new Promise((r) => setTimeout(r, 30));
      expect((window.claude.providers.catalog as any).mock.calls.length).toBe(before);
    });

    it('opening the menu again asks for a fresh list — "went away and came back"', async () => {
      render(<ModelPicker value={null} onSelect={() => {}} />);
      await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBe(1));
      const trigger = await screen.findByRole('button', { name: 'Model' });
      fireEvent.click(trigger);                       // open
      await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBe(2));
      fireEvent.click(trigger);                       // close — must NOT refetch
      // settle (negative assertion): closing must not refetch; the count stays at 2.
      await new Promise((r) => setTimeout(r, 30));
      expect((window.claude.providers.catalog as any).mock.calls.length).toBe(2);
      catalogRows = AFTER;
      fireEvent.click(trigger);                       // open again
      await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBe(3));
      search('Qwen');
      await waitFor(() => expect(screen.getByText(/Qwen3.5 9B/)).toBeTruthy());
    });

    it('stops listening when the picker goes away', () => {
      const view = render(<ModelPicker value={null} onSelect={() => {}} />);
      expect(subscribers.length).toBe(1);
      view.unmount();
      expect(unsubscribes, 'the subscription is torn down').toBe(1);
      expect(subscribers.length).toBe(0);
    });
  });

  // ── The in-session picker, same fix ──────────────────────────────────────────
  // ModelPickerPopup is the one you get from a session's header. Worth knowing
  // before reading these: its model LIST is the shared <ModelPicker> above, so the
  // fix arrives there. What the popup fetches for itself is only used to work out
  // which row is the session's current model, and it had the same one-shot
  // problem — after downloading a model and switching to it, the popup could not
  // name its provider until it was reopened. Two subscriptions per render is
  // therefore correct: the popup's own, and the nested picker's.
  describe('ModelPickerPopup keeps its list current', () => {
    const props = {
      open: true, onClose: () => {}, sessionId: 's1', currentModel: null,
      onSelectModel: () => {}, provider: 'native' as const, sendPtyCommand: () => true,
    };

    function nativeBridge() {
      bridge();
      (window.claude as any).native = { sessionsList: async () => [] };
    }

    it('a model downloaded with the popup open appears without reopening it', async () => {
      nativeBridge();
      const { default: ModelPickerPopup } = await import('../src/renderer/components/ModelPickerPopup');
      render(<ModelPickerPopup {...props} />);
      // No click needed: the popup's picker now opens straight to the
      // search+list view (status-bar chip default-expand change), so a click on
      // the "Model" trigger here would TOGGLE it closed instead of opening it.
      fireEvent.change(await screen.findByPlaceholderText(/Search/i), { target: { value: 'Qwen' } });
      await waitFor(() => expect(screen.queryByText(/Qwen3.5 9B/)).toBeNull());

      catalogRows = AFTER;
      expect(subscribers.length, 'the popup and its picker are both listening').toBe(2);
      subscribers.forEach((cb) => cb({ downloadId: 'd1', state: 'done' }));
      await waitFor(() => expect(screen.getByText(/Qwen3.5 9B/)).toBeTruthy());
    });

    it('the popup re-reads its own catalog when a download lands', async () => {
      nativeBridge();
      const { default: ModelPickerPopup } = await import('../src/renderer/components/ModelPickerPopup');
      render(<ModelPickerPopup {...props} />);
      await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBe(2));
      subscribers.forEach((cb) => cb({ downloadId: 'd1', state: 'done' }));
      // 4, not 3: the popup re-reads, and so does the picker inside it — its
      // panel now opens by default (status-bar chip default-expand change), so
      // it has a visible list to correct rather than a shut one to leave alone.
      await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBe(4));
    });

    it('stops listening when the popup goes away', async () => {
      nativeBridge();
      const { default: ModelPickerPopup } = await import('../src/renderer/components/ModelPickerPopup');
      const view = render(<ModelPickerPopup {...props} />);
      expect(subscribers.length).toBe(2);
      view.unmount();
      expect(unsubscribes, 'both subscriptions are torn down').toBe(2);
      expect(subscribers.length).toBe(0);
    });
  });
});

// ── Selectable models sort first ─────────────────────────────────────────────
describe('ModelPicker selectable-first ordering', () => {
  let providers: any[];
  let catalog: any[];
  let storedFavorites: string | null = null;

  const favoriteStorage = {
    getItem: (key: string) => key === 'youcoded-model-favorites' ? storedFavorites : null,
    setItem: (key: string, value: string) => { if (key === 'youcoded-model-favorites') storedFavorites = value; },
    removeItem: (key: string) => { if (key === 'youcoded-model-favorites') storedFavorites = null; },
    clear: () => { storedFavorites = null; },
  };

  function bridge() {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: {
        list: vi.fn(async () => providers),
        catalog: vi.fn(async () => catalog),
      },
      models: {
        onDownloadProgress: () => () => {},
      },
    };
  }

  function modelRows(): HTMLButtonElement[] {
    const panel = document.querySelector('[data-model-picker-portal]') ?? document.body;
    return [...panel.querySelectorAll('button')]
      .filter((button) => button.textContent?.includes(' · ')) as HTMLButtonElement[];
  }

  function rowLabels(): string[] {
    return modelRows().map((button) => button.textContent?.replace(/\s+/g, ' ').trim() ?? '');
  }

  const chatgptChoice: ModelChoice = { runtime: 'native', providerId: 'chatgpt', modelId: 'astra-chatgpt' };

  beforeEach(() => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: favoriteStorage });
    favoriteStorage.clear();
    providers = [];
    catalog = [];
    bridge();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('puts a searched selectable Astra result above an unavailable OpenRouter result without changing selected or disabled behavior', async () => {
    providers = [
      { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: false },
      { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT', ready: true },
    ];
    catalog = [
      { id: 'astra-openrouter', providerId: 'openrouter', label: 'Astra OpenRouter' },
      { id: 'astra-chatgpt', providerId: 'chatgpt', label: 'Astra ChatGPT' },
    ];

    render(<ModelPicker value={chatgptChoice} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'Astra' } });

    await waitFor(() => expect(rowLabels()).toEqual([
      'Astra ChatGPT · ChatGPT',
      'Astra OpenRouter · OpenRouter',
    ]));
    const selectable = modelRows().find((button) => button.textContent?.includes('Astra ChatGPT'))!;
    const unavailable = modelRows().find((button) => button.textContent?.includes('Astra OpenRouter'))!;
    expect(selectable.getAttribute('aria-pressed')).toBe('true');
    expect(selectable.disabled).toBe(false);
    expect(unavailable.disabled).toBe(true);
  });

  it('keeps catalogue order stable within the selectable and unavailable groups', async () => {
    providers = [
      { id: 'off-one', type: 'openrouter', label: 'Off one', ready: false },
      { id: 'on-one', type: 'chatgpt', label: 'On one', ready: true },
      { id: 'off-two', type: 'openrouter', label: 'Off two', ready: false },
      { id: 'on-two', type: 'chatgpt', label: 'On two', ready: true },
    ];
    catalog = [
      { id: 'off-one', providerId: 'off-one', label: 'Astra unavailable first' },
      { id: 'on-one', providerId: 'on-one', label: 'Astra selectable first' },
      { id: 'off-two', providerId: 'off-two', label: 'Astra unavailable second' },
      { id: 'on-two', providerId: 'on-two', label: 'Astra selectable second' },
    ];

    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'Astra' } });

    await waitFor(() => expect(rowLabels()).toEqual([
      'Astra selectable first · On one',
      'Astra selectable second · On two',
      'Astra unavailable first · Off one',
      'Astra unavailable second · Off two',
    ]));
  });

  it('does not let a pinned unavailable selected non-favourite outrank selectable favourites, while retaining its unavailable-group position', async () => {
    providers = [
      { id: 'offline-selected', type: 'openrouter', label: 'Offline selected', ready: false },
      { id: 'offline-favourite', type: 'openrouter', label: 'Offline favourite', ready: false },
      { id: 'ready-favourite', type: 'chatgpt', label: 'Ready favourite', ready: true },
    ];
    catalog = [
      { id: 'selected', providerId: 'offline-selected', label: 'Astra selected offline' },
      { id: 'offline-favourite', providerId: 'offline-favourite', label: 'Astra favourite offline' },
      { id: 'ready-favourite', providerId: 'ready-favourite', label: 'Astra favourite ready' },
    ];
    localStorage.setItem('youcoded-model-favorites', JSON.stringify([
      'offline-favourite:offline-favourite',
      'ready-favourite:ready-favourite',
    ]));

    render(
      <ModelPicker
        value={{ runtime: 'native', providerId: 'offline-selected', modelId: 'selected' }}
        onSelect={() => {}}
        includeClaude={false}
        defaultOpen
        layout="inline"
        pinSelectedToTop
      />,
    );

    await waitFor(() => expect(rowLabels()).toEqual([
      'Astra favourite ready · Ready favourite',
      'Astra selected offline · Offline selected',
      'Astra favourite offline · Offline favourite',
    ]));
  });

  // WHY: a big catalog (an OpenRouter-class provider is dozens of models; stress
  // scale is 300+) used to draw every matching row at once — ~24,000 page
  // elements for a one-letter query. Search results now share the same
  // draw-50-then-grow-on-scroll window every other long list uses.
  describe('search results reveal', () => {
    let io: ReturnType<typeof installFiringIntersectionObserver>;
    beforeEach(() => { io = installFiringIntersectionObserver(); });
    afterEach(() => io.restore());

    it('draws one chunk of a 400-model search result and grows it on scroll', async () => {
      providers = [{ id: 'astra', type: 'openrouter', label: 'Astra', ready: true }];
      catalog = Array.from({ length: 400 }, (_, i) => ({
        id: `astra-${i}`, providerId: 'astra', label: `Astra Model ${i}`,
      }));

      render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
      fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'a' } });

      await waitFor(() => expect(modelRows().length).toBe(REVEAL_CHUNK));
      act(() => io.fireAll());
      await waitFor(() => expect(modelRows().length).toBe(REVEAL_CHUNK * 2));
    });
  });
});

// ── Recommended-models bands ─────────────────────────────────────────────────
// 2026-09-20: the default view used to be favourites-only, which opened EMPTY
// on a fresh install. It now leads with favourites and carries three closed-set
// bands below them — Claude Code's aliases, the ChatGPT plan's named families,
// and a curated OpenRouter list — sorted to the bottom (Destin's words).
//
// The rules under test, from his answers that day:
//   · a connected first-party plan REPLACES the plan-shaped recommendations it
//     duplicates, family by family — never the other providers' rows;
//   · every picker host gets the bands; a power user can hide them in
//     Assistant settings → General ("Show recommended models");
//   · search still reaches the whole catalogue either way — bands are
//     default-view furniture, not a filter.
describe('ModelPicker recommended-models bands', () => {
  let providers: any[];
  let catalog: any[];
  let store: Record<string, string>;

  const favoriteStorage = {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { store = {}; },
  };

  function bridge() {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: {
        list: vi.fn(async () => providers),
        catalog: vi.fn(async () => catalog),
      },
      models: { onDownloadProgress: () => () => {} },
    };
  }

  function modelRows(): HTMLButtonElement[] {
    const panel = document.querySelector('[data-model-picker-portal]') ?? document.body;
    return [...panel.querySelectorAll('button')]
      .filter((button) => button.textContent?.includes(' · ')) as HTMLButtonElement[];
  }

  function rowLabels(): string[] {
    return modelRows().map((button) => button.textContent?.replace(/\s+/g, ' ').trim() ?? '');
  }

  const OR = { id: 'or', type: 'openrouter', label: 'OpenRouter', ready: true };
  const GPT_PLAN = { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT Plan', ready: true };

  beforeEach(() => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: favoriteStorage });
    store = {};
    providers = [];
    catalog = [];
    bridge();
  });

  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('bands plan models then recommendations below no favourites, in band order', async () => {
    providers = [OR, GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
      { id: 'openai/gpt-5', providerId: 'or', label: 'GPT-5' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    // The ordinary catalogue row ("GPT-5") is absent — the bands are a closed
    // set, never a second scrollable catalogue.
    await waitFor(() => expect(rowLabels()).toEqual([
      'GPT-5.6 Luna · ChatGPT Plan',
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
    ]));
  });

  it('keeps a starred ordinary model above every band', async () => {
    providers = [OR, GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
      { id: 'openai/gpt-5', providerId: 'or', label: 'GPT-5' },
    ];
    localStorage.setItem('youcoded-model-favorites', JSON.stringify(['or:openai/gpt-5']));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    await waitFor(() => expect(rowLabels()).toEqual([
      'GPT-5 · OpenRouter',
      'GPT-5.6 Luna · ChatGPT Plan',
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
    ]));
  });

  it('lifts a starred banded row into the favourites group, above the other bands', async () => {
    providers = [OR, GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    localStorage.setItem('youcoded-model-favorites', JSON.stringify(['or:~deepseek/deepseek-pro-latest']));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    // Destin's ladder is "below user FAVOURITES": a star promotes the row into
    // the favourites group, ahead of the plan and recommended bands it would
    // otherwise sit inside.
    await waitFor(() => expect(rowLabels()).toEqual([
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
      'GPT-5.6 Luna · ChatGPT Plan',
    ]));
    const star = screen.getByRole('button', { name: 'Unfavourite DeepSeek: DeepSeek Pro Latest' });
    expect(star.getAttribute('aria-pressed')).toBe('true');
  });

  it('orders the whole ladder when Claude Code is included: aliases, plan, recommendations', async () => {
    providers = [OR, GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    await waitFor(() => expect(rowLabels()).toEqual([
      'Haiku · Claude Code',
      'Sonnet · Claude Code',
      'Opus · Claude Code',
      'Fable · Claude Code',
      'GPT-5.6 Luna · ChatGPT Plan',
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
    ]));
  });

  it('the plan replaces only the gpt recommendations, family by family', async () => {
    providers = [GPT_PLAN, OR];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: 'gpt-5.6-terra', providerId: 'chatgpt', label: 'GPT-5.6 Terra' },
      { id: '~openai/gpt-luna-latest', providerId: 'or', label: 'OpenAI: GPT Luna Latest' },
      { id: '~openai/gpt-terra-latest', providerId: 'or', label: 'OpenAI: GPT Terra Latest' },
      { id: '~openai/gpt-sol-latest', providerId: 'or', label: 'OpenAI: GPT Sol Latest' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    // Luna and Terra stand down (the plan lists them); Sol has no plan row, so
    // its OpenRouter endpoint stays; DeepSeek is not plan-shaped and stays.
    await waitFor(() => expect(rowLabels()).toEqual([
      'GPT-5.6 Luna · ChatGPT Plan',
      'GPT-5.6 Terra · ChatGPT Plan',
      'OpenAI: GPT Sol Latest · OpenRouter',
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
    ]));
    expect(screen.queryByText('OpenAI: GPT Luna Latest · OpenRouter')).toBeNull();
    expect(screen.queryByText('OpenAI: GPT Terra Latest · OpenRouter')).toBeNull();
  });

  it('a new plan generation replaces only its matching OpenRouter family', async () => {
    providers = [GPT_PLAN, OR];
    catalog = [
      { id: 'gpt-6-luna', providerId: 'chatgpt', label: 'GPT-6 Luna' },
      { id: 'gpt-6-sol', providerId: 'chatgpt', label: 'GPT-6 Sol' },
      { id: 'gpt-console', providerId: 'chatgpt', label: 'GPT Console' },
      { id: '~openai/gpt-luna-latest', providerId: 'or', label: 'GPT Luna Latest' },
      { id: '~openai/gpt-sol-latest', providerId: 'or', label: 'GPT Sol Latest' },
      { id: '~openai/gpt-terra-latest', providerId: 'or', label: 'GPT Terra Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    // WHY: new plan versions are live catalog data; substring lookalikes must
    // not crowd the default band or suppress a different family's fallback.
    await waitFor(() => expect(rowLabels()).toEqual([
      'GPT-6 Luna · ChatGPT Plan',
      'GPT-6 Sol · ChatGPT Plan',
      'GPT Terra Latest · OpenRouter',
    ]));
  });

  it('a plan family with no OpenRouter recommendation still appears in the plan band', async () => {
    providers = [GPT_PLAN, OR];
    catalog = [
      { id: 'gpt-5.6-astra', providerId: 'chatgpt', label: 'GPT-5.6 Astra' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    await waitFor(() => expect(rowLabels()).toEqual([
      'GPT-5.6 Astra · ChatGPT Plan',
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
    ]));
  });

  it('does not band OpenRouter claude rows either way — the curated list, not the family, decides', async () => {
    providers = [OR];
    catalog = [
      { id: '~anthropic/claude-sonnet-latest', providerId: 'or', label: 'Anthropic: Claude Sonnet Latest' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    // Claude Code is not even signed in here (status never asked) — and the
    // claude row is not curated, so no state of CC would band it. The status
    // landing later cannot re-band it either: replacement removes, never adds.
    await waitFor(() => expect(rowLabels()).toEqual([
      'DeepSeek: DeepSeek Pro Latest · OpenRouter',
    ]));
    expect(screen.queryByText('Anthropic: Claude Sonnet Latest · OpenRouter')).toBeNull();
  });

  it('a provider this install does not have contributes no recommended rows', async () => {
    providers = [GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    await waitFor(() => expect(rowLabels()).toEqual([
      'GPT-5.6 Luna · ChatGPT Plan',
    ]));
  });

  it('the setting hides the bands but not favourites', async () => {
    providers = [OR, GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
      { id: 'openai/gpt-5', providerId: 'or', label: 'GPT-5' },
    ];
    localStorage.setItem('youcoded-model-favorites', JSON.stringify(['or:openai/gpt-5']));
    localStorage.setItem('youcoded-recommended-models-hidden', '1');
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    await waitFor(() => expect(rowLabels()).toEqual(['GPT-5 · OpenRouter']));
  });

  it('reads the recommendation setting again when an already-mounted picker opens', async () => {
    providers = [OR];
    catalog = [
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek Pro Latest' },
    ];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    // Settings keeps this picker mounted while its neighbouring toggle writes
    // the preference. Opening it must read the latest value, not its mount value.
    localStorage.setItem('youcoded-recommended-models-hidden', '1');
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    expect(await screen.findByText('No favorites yet. Search for a model, then star it to keep it here.'))
      .toBeInTheDocument();
    expect(rowLabels()).toEqual([]);
  });

  it('search still reaches the full catalogue while the bands are hidden', async () => {
    providers = [OR, GPT_PLAN];
    catalog = [
      { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
      { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' },
    ];
    localStorage.setItem('youcoded-recommended-models-hidden', '1');
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'luna' } });

    await waitFor(() => expect(rowLabels()).toEqual(['GPT-5.6 Luna · ChatGPT Plan']));
  });

  it('narrows the empty state to no rows at all when the bands are hidden', async () => {
    providers = [OR];
    catalog = [{ id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' }];
    localStorage.setItem('youcoded-recommended-models-hidden', '1');
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    expect(await screen.findByText('No favorites yet. Search for a model, then star it to keep it here.'))
      .toBeInTheDocument();
    expect(screen.queryByText('DeepSeek: DeepSeek Pro Latest · OpenRouter')).toBeNull();
  });

  it('keeps the bands visible with the original empty message absent', async () => {
    providers = [OR];
    catalog = [{ id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' }];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));

    await waitFor(() => expect(rowLabels()).toEqual(['DeepSeek: DeepSeek Pro Latest · OpenRouter']));
    expect(screen.queryByText('No favorites yet. Search for a model, then star it to keep it here.'))
      .toBeNull();
  });
});

// ── The inline layout (the Model & effort dialog) ────────────────────────────
/**
 * Two bugs `explore` found on 2026-09-26 in the Model & effort dialog, which hosts this
 * picker with `layout="inline"` above its Effort buttons and Fast mode switch:
 * 1. Pressing any other control in the dialog counted as "a click outside the picker" and
 *    collapsed the list; the dialog shrank, the button left the pointer before the release,
 *    and the click was lost — every first click in the dialog did nothing.
 * 2. "Filter and sort" opened nothing: its popover was positioned only after finding the
 *    dropdown trigger, which the inline layout never draws.
 */
describe('ModelPicker — inline layout', () => {
  beforeEach(() => {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
      models: { onDownloadProgress: () => () => {} },
    };
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  const host = () => render(
    <div>
      <ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={() => {}} includeClaude defaultOpen layout="inline" />
      <button type="button">Low</button>
    </div>,
  );

  it('pressing another control in the dialog leaves the list open', async () => {
    host();
    const search = await screen.findByLabelText('Search all models');
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Low' }));
    expect(search).toBeInTheDocument();
    expect(screen.getByLabelText('Search all models')).toBe(search);
  });

  it('"Filter and sort" opens its filters', async () => {
    host();
    fireEvent.click(await screen.findByRole('button', { name: 'Filter and sort' }));
    expect(await screen.findByText('Source')).toBeInTheDocument();
  });
});

// Destin (2026-12-14): clicking a filter chip with no search typed showed "No
// favorites yet" — the chips only narrowed the favourites+bands pool, so a
// provider whose models were never starred looked empty. A chip is a filter
// intent: it reaches the whole catalogue, favourites still sorting first.
describe('ModelPicker — a filter chip reaches every model, not just favourites', () => {
  beforeEach(() => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    localStorage.clear();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  const OR = { id: 'or', type: 'openrouter', label: 'OpenRouter', ready: true };

  function modelRows(): string[] {
    // Inline layout draws no portal marker (the rows are ordinary descendants),
    // so the fallback is the whole body — which also covers the portaled filter
    // popover; its chips carry no ' · ' and cannot be mistaken for model rows.
    return [...document.querySelectorAll('button')]
      .filter((button) => button.textContent?.includes(' · '))
      .map((button) => button.textContent?.replace(/\s+/g, ' ').trim() ?? '');
  }

  it('a source chip lists that provider\'s unstarred models instead of "No favorites yet"', async () => {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn().mockResolvedValue([OR]), catalog: vi.fn().mockResolvedValue([
        { id: '~openai/gpt-5', providerId: 'or', label: 'GPT-5' },
        { id: '~qwen/qwen-3', providerId: 'or', label: 'Qwen 3' },
      ]) },
      models: { onDownloadProgress: () => () => {} },
    };
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} defaultOpen layout="inline" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Filter and sort' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OpenRouter' }));

    // No favourites exist: before the fix this showed the favourites empty
    // message and zero rows; both of the provider's models must be listed.
    await waitFor(() => expect(modelRows().sort()).toEqual(['GPT-5 · OpenRouter', 'Qwen 3 · OpenRouter']));
    expect(screen.queryByText('No favorites yet. Search for a model, then star it to keep it here.')).toBeNull();
  });

  it('keeps favourites sorting first inside a chip\'s full-provider result', async () => {
    localStorage.setItem('youcoded-model-favorites', JSON.stringify(['or:~qwen/qwen-3']));
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn().mockResolvedValue([OR]), catalog: vi.fn().mockResolvedValue([
        { id: '~openai/gpt-5', providerId: 'or', label: 'GPT-5' },
        { id: '~qwen/qwen-3', providerId: 'or', label: 'Qwen 3' },
      ]) },
      models: { onDownloadProgress: () => () => {} },
    };
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} defaultOpen layout="inline" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Filter and sort' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OpenRouter' }));

    await waitFor(() => expect(modelRows()).toEqual(['Qwen 3 · OpenRouter', 'GPT-5 · OpenRouter']));
  });

  it('a chip whose filter matches nothing says so, not "No favorites yet"', async () => {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn().mockResolvedValue([OR]), catalog: vi.fn().mockResolvedValue([
        // A recommended row exists (so the install has pickable models — the
        // "no providers" block never draws), but it is not local, so the
        // "Runs on this device" chip matches nothing.
        { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek Pro' },
      ]) },
      models: { onDownloadProgress: () => () => {} },
    };
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} defaultOpen layout="inline" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Filter and sort' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Runs on this device' }));

    expect(await screen.findByText('No models match.')).toBeInTheDocument();
    expect(screen.queryByText('No favorites yet. Search for a model, then star it to keep it here.')).toBeNull();
  });
});

// ── The chat's model menu for a Claude Code session ─────────────────────────
// ui-model-picker#MP-1 (Destin, 2026-09-29): a Claude Code session only ever has
// its four models, so the menu shows them all with no search field; and "Manage
// models" is the list's own last row, not a footer apart from the models.
describe('ModelPicker — flat, no search (Claude Code menu)', () => {
  beforeEach(() => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    (window as any).claude = {
      providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
      models: { onDownloadProgress: () => () => {} },
    };
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  it('lists every Claude model with no search box, then Manage models', async () => {
    const onManage = vi.fn();
    render(
      <ModelPicker
        value={{ runtime: 'claude', alias: 'sonnet' }}
        onSelect={() => {}}
        includeClaude
        includeNative={false}
        defaultOpen
        layout="flat"
        hideSearch
        onManageModels={onManage}
      />,
    );
    await screen.findByText(/Manage models/);
    const text = document.body.textContent ?? '';
    for (const name of ['Haiku', 'Sonnet', 'Opus', 'Fable']) expect(text).toContain(`${name} · Claude Code`);
    expect(screen.queryByRole('textbox', { name: 'Search all models' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Manage models/ }));
    expect(onManage).toHaveBeenCalled();
  });

  // Destin asked for it to scroll with the models as their final row, not sit pinned under the list.
  it('puts Manage models inside the scrolling list, as its last row', async () => {
    render(
      <ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={() => {}} includeClaude includeNative={false}
        defaultOpen layout="flat" hideSearch onManageModels={() => {}} />,
    );
    const manage = await screen.findByRole('button', { name: /Manage models/ });
    const scroller = manage.closest('.overflow-y-auto');
    expect(scroller).not.toBeNull();
    expect(scroller!.lastElementChild).toBe(manage);
  });
});

/** Remote-access roadmap: "the model picker offers models the browser cannot actually run, so choosing one saves a default that
 *  quietly does nothing there". The app's own engine runs only on a screen whose capabilities say so. */
describe('ModelPicker — offers only the models this screen can run', () => {
  const NATIVE_LABEL = 'Nimbus Native One';
  function bridge(capabilities: typeof DESKTOP_WINDOW_CAPABILITIES) {
    (globalThis as any).window.claude = {
      capabilities,
      providers: {
        list: vi.fn().mockResolvedValue([{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }]),
        catalog: vi.fn().mockResolvedValue([{ id: 'nimbus-1', providerId: 'cloud', label: NATIVE_LABEL }]),
      },
      models: { onDownloadProgress: () => () => {} },
    };
  }
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  const host = () => render(<ModelPicker value={null} onSelect={() => {}} defaultOpen layout="inline" />);

  it("the computer's own window lists the app's native models next to Claude Code's", async () => {
    bridge(DESKTOP_WINDOW_CAPABILITIES);
    host();
    // The list opens on favourites; search reaches the whole catalogue.
    fireEvent.change(await screen.findByLabelText('Search all models'), { target: { value: 'Nimbus' } });
    expect(await screen.findByText(NATIVE_LABEL)).toBeInTheDocument();
  });

  it('a screen that cannot run them (a phone, the paired Android app) lists Claude Code models only', async () => {
    bridge(REMOTE_SCREEN_CAPABILITIES);
    host();
    const search = await screen.findByLabelText('Search all models');
    // The list has loaded (the provider call answered); the native row is simply not offered, even when searched for by name.
    await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBeGreaterThan(0));
    fireEvent.change(search, { target: { value: 'Nimbus' } });
    expect(screen.queryByText(NATIVE_LABEL)).toBeNull();
    fireEvent.change(search, { target: { value: 'Sonnet' } });
    expect(screen.getAllByText(/Sonnet/i).length).toBeGreaterThan(0);
  });
});

/** One-core R6-1 (Destin, 2026-09-11: "remote access should be identical to the desktop"): a native session runs on the COMPUTER, so a phone
 *  watching a current computer (which says `nativeSessions: true` in its handshake) is offered native models in the ordinary new-session
 *  picker too, not only in the host-run ones. An older computer says nothing and the phone keeps hiding them (the test above). */
describe('ModelPicker — a phone watching a current computer may start a native session', () => {
  const LABEL = 'Nimbus Native One';
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });
  it('the ordinary new-session picker lists native models on a phone whose computer says nativeSessions', async () => {
    (globalThis as any).window.claude = {
      capabilities: { ...REMOTE_SCREEN_CAPABILITIES, nativeSessions: true },
      providers: {
        list: vi.fn().mockResolvedValue([{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }]),
        catalog: vi.fn().mockResolvedValue([{ id: 'nimbus-1', providerId: 'cloud', label: LABEL }]),
      },
      models: { onDownloadProgress: () => () => {} },
    };
    render(<ModelPicker value={null} onSelect={() => {}} defaultOpen layout="inline" />);
    fireEvent.change(await screen.findByLabelText('Search all models'), { target: { value: 'Nimbus' } });
    expect(await screen.findByText(LABEL)).toBeInTheDocument();
    expect(screen.queryByText('These models can only be chosen on your computer.')).toBeNull();
  });
});

/** Review fix: a picker whose choice is saved or run by the COMPUTER (naming model, specialist tiers, switching or resuming a
 *  native conversation) must keep native models on a phone; only a picker choosing what THIS screen runs hides them. */
describe('ModelPicker — pickers that choose for the computer keep native models on a phone', () => {
  const LABEL = 'Nimbus Native One';
  function bridge(caps = REMOTE_SCREEN_CAPABILITIES) {
    (globalThis as any).window.claude = {
      capabilities: caps,
      providers: {
        list: vi.fn().mockResolvedValue([{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }]),
        catalog: vi.fn().mockResolvedValue([{ id: 'nimbus-1', providerId: 'cloud', label: LABEL }]),
      },
      models: { onDownloadProgress: () => () => {} },
    };
  }
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });
  const search = async (q: string) => fireEvent.change(await screen.findByLabelText('Search all models'), { target: { value: q } });

  it('a native-only picker marked runsOn="host" lists native models on a phone', async () => {
    bridge();
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} runsOn="host" defaultOpen layout="inline" />);
    await search('Nimbus');
    expect(await screen.findByText(LABEL)).toBeInTheDocument();
  });

  it('a native-only picker that chooses what THIS screen runs, on a phone, says so in one sentence instead of showing nothing', async () => {
    bridge();
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} defaultOpen layout="inline" />);
    await waitFor(() => expect((window.claude.providers.catalog as any).mock.calls.length).toBeGreaterThan(0));
    expect(await screen.findByText('These models can only be chosen on your computer.')).toBeInTheDocument();
    expect(screen.queryByText(/not set up any model providers/)).toBeNull();
  });

  it('a saved native model this screen does not list shows its friendly name, not the bare id', async () => {
    bridge();
    render(<ModelPicker value={{ runtime: 'native', providerId: 'cloud', modelId: 'nimbus-1' }} onSelect={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent(`${LABEL} · Cloud`);
  });
});

// ── Check for new models ─────────────────────────────────────────────────────
// A model released today is not in the once-a-day list; an empty search offers a refresh.
describe('ModelPicker — Check for new models on an empty search', () => {
  const OR = { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true };
  function bridge(refreshCatalog?: ReturnType<typeof vi.fn>) {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: {
        list: vi.fn().mockResolvedValue([OR]),
        catalog: vi.fn().mockResolvedValue([{ id: 'a/one', providerId: 'openrouter', label: 'One' }]),
        ...(refreshCatalog ? { refreshCatalog } : {}),
      },
      models: { onDownloadProgress: () => () => {} },
    };
  }
  const searchNothing = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'zzzz' } });
  };
  beforeEach(() => { (globalThis as any).window = (globalThis as any).window ?? {}; });
  afterEach(() => { cleanup(); delete (globalThis as any).window.claude; });

  it('refreshes and says the list is up to date when nothing new matches', async () => {
    const refreshCatalog = vi.fn().mockResolvedValue({ added: 0, failed: [] });
    bridge(refreshCatalog);
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await searchNothing();
    fireEvent.click(await screen.findByRole('button', { name: 'Check for new models' }));
    expect(await screen.findByText('The model list is up to date. Nothing matches “zzzz”.')).toBeInTheDocument();
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('names a source it could not reach', async () => {
    bridge(vi.fn().mockResolvedValue({ added: 0, failed: ['OpenRouter'] }));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await searchNothing();
    fireEvent.click(await screen.findByRole('button', { name: 'Check for new models' }));
    expect(await screen.findByText(/Couldn't reach OpenRouter to check for new models/)).toBeInTheDocument();
  });

  it('no button where the bridge cannot refresh', async () => {
    bridge(undefined);
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await searchNothing();
    expect(await screen.findByText(/No models match/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check for new models' })).toBeNull();
  });

  it('a phone paired to an older computer: the button goes away, with no error', async () => {
    bridge(vi.fn().mockRejectedValue(Object.assign(new Error('remote-unsupported: provider:refresh-catalog'), { code: 'REMOTE_UNSUPPORTED' })));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await searchNothing();
    fireEvent.click(await screen.findByRole('button', { name: 'Check for new models' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Check for new models|Checking/ })).toBeNull());
    expect(screen.queryByText(/Couldn't reach/)).toBeNull();
  });
});

// ── The keyboard on a phone ──────────────────────────────────────────────────
/**
 * Destin, 2026-12-14, on his iPhone: tapping the model search made the keyboard appear and "close" the panel. Measured on
 * the phone, it never closed: the page does not resize for the keyboard, so the panel opened BELOW the Model button, where
 * the keyboard then sat. The panel must be placed by the VISIBLE height (visualViewport), not the layout height.
 */
describe('ModelPicker — placed in the visible area when a keyboard shortens it', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('opens upward when the keyboard leaves no room below the button, and moves when the visible area changes', async () => {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
      models: { onDownloadProgress: () => () => {} },
    };
    const listeners = new Set<() => void>();
    const vv = { height: 800, offsetTop: 0, addEventListener: (_: string, f: () => void) => listeners.add(f), removeEventListener: (_: string, f: () => void) => listeners.delete(f) };
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    const rect = { top: 300, bottom: 340, left: 20, right: 360, width: 340, height: 40, x: 20, y: 300, toJSON: () => ({}) };
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
    try {
      render(<ModelPicker value={null} onSelect={() => {}} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
      const panel = () => document.querySelector('[data-model-picker-portal]') as HTMLElement;
      await waitFor(() => expect(panel()).not.toBeNull());
      // Room below (800 high): the panel hangs under the button.
      expect(panel().style.top).toBe('344px');
      // The keyboard rises: the visible area is 380 high, so under the button is only 32px. The panel goes above it.
      await act(async () => { vv.height = 380; listeners.forEach((f) => f()); });
      await waitFor(() => expect(panel().style.top).toBe(''));
      expect(panel().style.bottom).toBe('504px'); // 800 - 300 + 4
    } finally { spy.mockRestore(); }
  });
});
