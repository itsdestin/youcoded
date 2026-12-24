// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react';
import ModelPicker, { type ModelChoice } from '../src/renderer/components/model/ModelPicker';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

// A failed provider load must not say "Choose how answers are powered": a swallowed error
// leaves no rows, and a native-only picker would offer a first-time choice to someone who has them.
describe('ModelPicker — a failed provider load is not "no providers set up"', () => {
  function bridge(list: ReturnType<typeof vi.fn>, catalog: ReturnType<typeof vi.fn>) {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // the computer's window: native models can run here
      providers: { list, catalog },
      models: { onDownloadProgress: () => () => {} },
    };
  }

  const openPanel = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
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
    expect(screen.queryByText('Choose how answers are powered')).toBeNull();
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
    expect(screen.queryByText('Choose how answers are powered')).toBeNull();
  });

  it('a model app on this computer with no models is not told to come back online', async () => {
    bridge(
      vi.fn().mockResolvedValue([{ id: 'p1', type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', ready: true }]),
      vi.fn().mockResolvedValue([]),
    );
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();

    expect(await screen.findByText('No models from Ollama. Check that it is running and has a model downloaded.')).toBeInTheDocument();
    expect(screen.queryByText(/back online/i)).toBeNull();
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
    expect(screen.queryByText('Choose how answers are powered')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('blames the connection only when the computer says it is offline', async () => {
    const list = vi.fn().mockResolvedValue([{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }]);
    bridge(list, vi.fn().mockResolvedValue([]));
    (window.claude as any).network = { check: vi.fn(async () => ({ online: false })) };
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();
    expect(await screen.findByText(/Models load when you are back online/)).toBeInTheDocument();
    cleanup();

    bridge(list, vi.fn().mockResolvedValue([]));
    const check = vi.fn(async () => ({ online: true }));
    (window.claude as any).network = { check };
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();
    await screen.findByText(/list of models could not be loaded\./);
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect(screen.queryByText(/back online/)).toBeNull();
  });

  it('Try again asks for the lists again, not only the saved copy', async () => {
    const catalog = vi.fn().mockResolvedValue([]);
    bridge(vi.fn().mockResolvedValue([{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }]), catalog);
    const refreshCatalog = vi.fn(async () => {
      catalog.mockResolvedValue([{ id: 'm1', providerId: 'openrouter', label: 'Model One' }]);
      return { added: 1, failed: [] };
    });
    (window.claude.providers as any).refreshCatalog = refreshCatalog;
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(/could not be loaded/)).toBeNull());
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('offers to type a model name without searching first when nothing else can be picked', async () => {
    bridge(
      vi.fn().mockResolvedValue([{ id: 'mine', type: 'openai-compatible', label: 'Mine', ready: true }]),
      vi.fn().mockResolvedValue([]),
    );
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();
    expect(await screen.findByRole('button', { name: /Type a model name.*Mine/ })).toBeInTheDocument();
  });

  it('Retry loads again, and a real empty result may then say none are set up', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('not readable')).mockResolvedValue([]);
    bridge(list, vi.fn().mockResolvedValue([]));
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await openPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Choose how answers are powered')).toBeInTheDocument();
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
    expect(await screen.findByText('Choose how answers are powered')).toBeInTheDocument();
  });
});

// The list refreshes after a download while the picker stays open. It listens to the download-progress
// push: `engine.onModelsChanged` has no sender in main, and the engine is not running during a download.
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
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
      const trigger = await screen.findByRole('button', { name: /^Model:/ });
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

  // ModelPickerPopup's list is the shared <ModelPicker>; it also fetches for itself to name the current
  // model, so two subscriptions per render is correct.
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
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
      />,
    );

    await waitFor(() => expect(rowLabels()).toEqual([
      'Astra favourite ready · Ready favourite',
      'Astra selected offline · Offline selected',
      'Astra favourite offline · Offline favourite',
    ]));
  });

  // Search results draw 50 and grow on scroll, like every long list, or a one-letter query draws thousands.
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
      fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
      fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'a' } });

      await waitFor(() => expect(modelRows().length).toBe(REVEAL_CHUNK));
      act(() => io.fireAll());
      await waitFor(() => expect(modelRows().length).toBe(REVEAL_CHUNK * 2));
    });
  });
});

// Recommended-models bands under favourites (so a fresh install is not empty): Claude Code aliases, ChatGPT
// plan families, curated OpenRouter.
//   - A connected plan replaces the recommendations it duplicates, family by family, never other providers'.
//   - Every picker host gets the bands; Assistant settings → General can hide them.
//   - Search reaches the whole catalogue either way.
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

    // A star promotes the row into favourites, above the plan and recommended bands.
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

    // Luna and Terra stand down (the plan lists them); Sol and DeepSeek stay.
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

    // Plan versions are live data: substring lookalikes must not crowd the band or suppress another family.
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'luna' } });

    await waitFor(() => expect(rowLabels()).toEqual(['GPT-5.6 Luna · ChatGPT Plan']));
  });

  it('narrows the empty state to no rows at all when the bands are hidden', async () => {
    providers = [OR];
    catalog = [{ id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' }];
    localStorage.setItem('youcoded-recommended-models-hidden', '1');
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

    expect(await screen.findByText('No favorites yet. Search for a model, then star it to keep it here.'))
      .toBeInTheDocument();
    expect(screen.queryByText('DeepSeek: DeepSeek Pro Latest · OpenRouter')).toBeNull();
  });

  it('keeps the bands visible with the original empty message absent', async () => {
    providers = [OR];
    catalog = [{ id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' }];
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));

    await waitFor(() => expect(rowLabels()).toEqual(['DeepSeek: DeepSeek Pro Latest · OpenRouter']));
    expect(screen.queryByText('No favorites yet. Search for a model, then star it to keep it here.'))
      .toBeNull();
  });
});

// The inline layout (Model & effort dialog): pressing another control must not count as a click outside
// (the list collapses, the button moves, the click is lost), and "Filter and sort" must open without a
// dropdown trigger to anchor on.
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

// A filter chip reaches the whole catalogue (favourites first), not only favourites and bands.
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

// A Claude Code session has only four models: all shown, no search, and "Manage models" is the last row.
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

  // Manage models scrolls with the list, not pinned under it.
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

/** A native session runs on the computer, so a phone watching a current one (`nativeSessions: true` in the
 *  handshake) is offered native models; an older computer says nothing and they stay hidden. */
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
    expect(screen.queryByText(/Choose how answers are powered/)).toBeNull();
  });

  it('a saved native model this screen does not list shows its friendly name, not the bare id', async () => {
    bridge();
    render(<ModelPicker value={{ runtime: 'native', providerId: 'cloud', modelId: 'nimbus-1' }} onSelect={() => {}} />);
    expect(await screen.findByRole('button', { name: /^Model:/ })).toHaveTextContent(`${LABEL} · Cloud`);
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
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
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

// On a phone the page does not resize for the keyboard, so the panel is placed by the visible height
// (visualViewport), or it opens under the keyboard.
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
      fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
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

// Opening the list left the keyboard behind, so typing a model's name went nowhere.
describe('ModelPicker — opening the list', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  it('puts the cursor in the search box, and Escape hands it back to the button', async () => {
    (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, providers: { list: async () => [], catalog: async () => [] }, models: { onDownloadProgress: () => () => {} } };
    render(<ModelPicker value={null} onSelect={() => {}} />);
    const trigger = await screen.findByRole('button', { name: /^Model:/ });
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Search all models' })).toHaveFocus());
  });
});

// First run: the model just chosen is still downloading, so no model can be picked yet.
describe('ModelPicker — a model that is still downloading', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('is listed with its progress, instead of "no providers set up"', async () => {
    let progress: (p: any) => void = () => {};
    const download = { downloadId: 'd1', repo: 'a/9b', quant: 'Q4', state: 'downloading', receivedBytes: 38, totalBytes: 100, parts: 1, currentPart: 1 };
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn(async () => []), catalog: vi.fn(async () => []) },
      models: {
        onDownloadProgress: (cb: any) => { progress = cb; return () => {}; },
        installed: vi.fn(async () => [{ id: 'Qwen3.5-9B-Q4', quant: 'Q4', status: 'unfinished', download }]),
      },
    };
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    expect(await screen.findByText('Downloading 38%')).toBeInTheDocument();
    expect(screen.getByText('Qwen3.5 9B')).toBeInTheDocument();
    expect(screen.queryByText('You have not set up any model providers.')).toBeNull();
    act(() => progress({ ...download, receivedBytes: 40 }));
    expect(screen.getByText('Downloading 40%')).toBeInTheDocument();
  });
});

describe('ModelPicker — the model you were just using, and programs by name', () => {
  // A curated catalogue, so only recent use can list the other row.
  const providers = [{ id: 'mine', type: 'openrouter', label: 'Mine', ready: true }];
  const catalog = [{ id: 'small', providerId: 'mine', label: 'Small One' }, { id: 'big', providerId: 'mine', label: 'Big One' }];
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: queueBrowserStorage() });
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: vi.fn().mockResolvedValue(providers), catalog: vi.fn().mockResolvedValue(catalog) },
      models: { onDownloadProgress: () => () => {} },
    };
  });
  afterEach(() => { cleanup(); delete (window as any).claude; });

  const open = async () => fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
  const value = (modelId: string): ModelChoice => ({ runtime: 'native', providerId: 'mine', modelId });
  const search = (text: string) => fireEvent.change(screen.getByLabelText('Search all models'), { target: { value: text } });

  it('keeps the model switched away from in the list, with no search', async () => {
    const view = render(<ModelPicker value={value('small')} onSelect={() => {}} includeClaude={false} />);
    await open();
    expect(screen.queryByRole('button', { name: /Big One/ })).toBeNull();
    search('one');
    fireEvent.click(await screen.findByRole('button', { name: /^Big One/ }));
    view.rerender(<ModelPicker value={value('big')} onSelect={() => {}} includeClaude={false} />);
    await open();
    expect(await screen.findByRole('button', { name: /^Small One/ })).toBeInTheDocument();
  });

  it('a search naming an outside agent says it can be handed tasks', async () => {
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} onManageModels={() => {}} />);
    await open();
    search('codex');
    expect(await screen.findByText('Looking for the Codex program? Your assistant can hand it tasks.')).toBeInTheDocument();
    search('code'); // part of many model names, not a program's
    expect(screen.queryByText(/program\? Your assistant/)).toBeNull();
  });
});

describe('ModelPicker — a greyed model whose reason has a fix', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

  it('makes "Sign in to use" the link to where you sign in', async () => {
    (globalThis as any).window.claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: {
        list: vi.fn().mockResolvedValue([{ id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT', ready: false, enabled: true }]),
        catalog: vi.fn().mockResolvedValue([{ id: 'gpt-x', providerId: 'chatgpt', label: 'GPT X' }]),
      },
      models: { onDownloadProgress: () => () => {} },
    };
    const onManage = vi.fn();
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} defaultOpen layout="flat" hideSearch onManageModels={onManage} />);
    fireEvent.click(await screen.findByRole('button', { name: 'ChatGPT: Sign in to use' }));
    expect(onManage).toHaveBeenCalled();
  });
});
