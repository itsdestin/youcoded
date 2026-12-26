// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react';
import ModelPicker, { type ModelChoice } from '../src/renderer/components/model/ModelPicker';
import ModelPickerPopup from '../src/renderer/components/ModelPickerPopup';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { installBridge, modelRows, openPanel, resetWorld, rowFor, rowNames, searchBox, typeSearch, world } from './helpers/model-picker-rig';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { resetFailureDedupeForTests } from '../src/renderer/utils/report-failure';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

// The menu where a person picks which AI model a chat uses: the shared list (ModelPicker) and the status-bar dialog around it
// (ModelPickerPopup, which adds Effort and Fast mode).

beforeEach(() => { resetWorld(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

const OR = { id: 'or', type: 'openrouter', label: 'OpenRouter', ready: true };
const GPT_PLAN = { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT Plan', ready: true };
const noop = () => {};

describe('opening the model list', () => {
  it.each([
    ['provider list', () => installBridge({ list: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'providers:list': Error: config unreadable")) })],
    ['catalog', () => {
      world.providers = [OR];
      return installBridge({ catalog: vi.fn().mockRejectedValue(new Error('Request providers:catalog timed out')) });
    }],
  ])('a %s that failed says it could not load, with Try again, and no transport wrapper', async (_name, setup) => {
    setup();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();

    expect(await screen.findByRole('button', { name: /try again/i })).toBeInTheDocument();
    // WHY: a failed load once read as "no providers set up" and offered Add provider to someone who had them.
    expect(screen.queryByText(/how answers are powered/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /add provider/i })).toBeNull();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
  });

  it('Try again loads again, and a real empty result may then say none are set up, with a way to add one', async () => {
    const list = vi.fn().mockRejectedValue(new Error('not readable'));
    installBridge({ list });
    const opened = vi.fn();
    window.addEventListener('youcoded:open-model-providers', opened);
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();

    // The computer recovers; only a Try again that really asks again can find out.
    await screen.findByRole('button', { name: /try again/i });
    list.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText(/how answers are powered/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Choose' }));
    window.removeEventListener('youcoded:open-model-providers', opened);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Search all models')).toBeNull(); // the panel closed on the way out
  });

  // iPhone sweep F-5: setup finished offline saved the key but the catalogue could not load.
  it('a saved provider whose models are not loaded yet is not reported as "none set up"', async () => {
    world.providers = [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }];
    world.catalog = [];
    installBridge();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();

    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText(/how answers are powered/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /add provider/i })).toBeNull();
  });

  // WHY: the first load runs with the panel closed, and only an open re-asked, so a read lost during a phone's drop
  // left the list empty until the panel was opened.
  it('a remote reconnect loads again even with the panel closed', async () => {
    const bridge = installBridge({ list: vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValue([]) });
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await waitFor(() => expect(bridge.list).toHaveBeenCalledTimes(1));
    await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
    await waitFor(() => expect(bridge.list).toHaveBeenCalledTimes(2));
    await openPanel();
    expect(await screen.findByText(/how answers are powered/i)).toBeInTheDocument();
  });
});

describe('a model that finishes downloading while the list is open', () => {
  const BEFORE = [{ id: 'gpt-5', providerId: 'openrouter', label: 'GPT-5' }];
  const AFTER = [...BEFORE, { id: 'qwen-9b', providerId: 'local', label: 'Qwen Nine' }];
  beforeEach(() => {
    world.providers = [
      { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true },
      { id: 'local', type: 'local-engine', label: 'Local', ready: true },
    ];
    world.catalog = BEFORE;
  });

  it('shows up without closing the picker; an unfinished download changes nothing; unmounting stops listening', async () => {
    const bridge = installBridge();
    const view = render(<ModelPicker value={null} onSelect={noop} />);
    await openPanel();
    await typeSearch('Qwen');
    await waitFor(() => expect(bridge.catalogCalls()).toBeGreaterThan(1));
    expect(rowFor('Qwen')).toBeUndefined();

    const before = bridge.catalogCalls();
    bridge.pushDownload('downloading');
    bridge.pushDownload('verifying');
    // settle: no refetch may follow the unfinished download states.
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.catalogCalls()).toBe(before);

    world.catalog = AFTER;
    expect(bridge.listening(), 'the picker is listening at all').toBeGreaterThan(0);
    bridge.pushDownload('done');
    await waitFor(() => expect(rowFor('Qwen')).toBeDefined());

    view.unmount();
    expect(bridge.unsubscribed()).toBeGreaterThan(0);
    expect(bridge.listening()).toBe(0);
  });

  it('opening the list again asks for a fresh one, closing it does not', async () => {
    const bridge = installBridge();
    render(<ModelPicker value={null} onSelect={noop} />);
    await waitFor(() => expect(bridge.catalogCalls()).toBe(1));
    const trigger = await screen.findByRole('button', { name: /^Model:/ });
    fireEvent.click(trigger);
    await waitFor(() => expect(bridge.catalogCalls()).toBe(2));
    fireEvent.click(trigger);
    // settle: closing must not refetch; the count stays at 2.
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.catalogCalls()).toBe(2);
    world.catalog = AFTER;
    fireEvent.click(trigger);
    await waitFor(() => expect(bridge.catalogCalls()).toBe(3));
    await typeSearch('Qwen');
    await waitFor(() => expect(rowFor('Qwen')).toBeDefined());
  });

  describe('in the status-bar dialog of a native chat', () => {
    // The dialog fetches its own copy of the catalogue (to find the chat's current model) next to the picker inside it, so
    // two subscriptions and two reads per refresh are correct.
    const props = { open: true, onClose: noop, sessionId: 's1', currentModel: null, onSelectModel: noop, provider: 'native' as const, sendPtyCommand: () => true };

    it('shows the new model, re-reads both catalogues, and stops listening when closed', async () => {
      const bridge = installBridge({ native: { sessionsList: async () => [] } });
      const view = render(<ModelPickerPopup {...props} />);
      // No click: this picker opens straight onto search plus list.
      fireEvent.change(await screen.findByPlaceholderText(/search/i), { target: { value: 'Qwen' } });
      await waitFor(() => expect(bridge.catalogCalls()).toBe(2));
      expect(rowFor('Qwen')).toBeUndefined();
      expect(bridge.listening(), 'the dialog and its picker both listen').toBe(2);

      world.catalog = AFTER;
      bridge.pushDownload('done');
      await waitFor(() => expect(rowFor('Qwen')).toBeDefined());
      expect(bridge.catalogCalls()).toBe(4);

      view.unmount();
      expect(bridge.unsubscribed()).toBe(2);
      expect(bridge.listening()).toBe(0);
    });
  });
});

describe('the order of models in the list', () => {
  it('puts what you can choose above what you cannot, keeping selected and disabled state', async () => {
    world.providers = [
      { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: false },
      { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT', ready: true },
    ];
    world.catalog = [
      { id: 'astra-openrouter', providerId: 'openrouter', label: 'Astra OpenRouter' },
      { id: 'astra-chatgpt', providerId: 'chatgpt', label: 'Astra ChatGPT' },
    ];
    installBridge();
    const chosen: ModelChoice = { runtime: 'native', providerId: 'chatgpt', modelId: 'astra-chatgpt' };
    render(<ModelPicker value={chosen} onSelect={noop} includeClaude={false} />);
    await openPanel();
    await typeSearch('Astra');

    await waitFor(() => expect(rowNames()).toEqual(['Astra ChatGPT', 'Astra OpenRouter']));
    expect(rowFor('Astra ChatGPT')).toHaveAttribute('aria-pressed', 'true');
    expect(rowFor('Astra ChatGPT')).toBeEnabled();
    // WHY the disabled property, not a style: a row this install cannot run must be inert, whatever it looks like.
    expect(rowFor('Astra OpenRouter')).toBeDisabled();
  });

  it('keeps catalogue order within each group, and a pinned offline selection stays below the usable favourites', async () => {
    world.providers = [
      { id: 'off-one', type: 'openrouter', label: 'Off one', ready: false },
      { id: 'on-one', type: 'chatgpt', label: 'On one', ready: true },
      { id: 'off-two', type: 'openrouter', label: 'Off two', ready: false },
      { id: 'on-two', type: 'chatgpt', label: 'On two', ready: true },
    ];
    world.catalog = [
      { id: 'a', providerId: 'off-one', label: 'Astra unavailable first' },
      { id: 'b', providerId: 'on-one', label: 'Astra selectable first' },
      { id: 'c', providerId: 'off-two', label: 'Astra unavailable second' },
      { id: 'd', providerId: 'on-two', label: 'Astra selectable second' },
    ];
    installBridge();
    const view = render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();
    await typeSearch('Astra');
    await waitFor(() => expect(rowNames()).toEqual([
      'Astra selectable first', 'Astra selectable second', 'Astra unavailable first', 'Astra unavailable second',
    ]));
    view.unmount();

    // The pinned (current) model is offline and not a favourite: it leads its own group only, never the usable favourite.
    localStorage.setItem('youcoded-model-favorites', JSON.stringify(['off-one:a', 'on-two:d']));
    render(<ModelPicker value={{ runtime: 'native', providerId: 'off-two', modelId: 'c' }} onSelect={noop} includeClaude={false}
      defaultOpen layout="inline" />);
    await waitFor(() => expect(rowNames()).toEqual([
      'Astra selectable second', 'Astra unavailable second', 'Astra unavailable first',
    ]));
    // A model this install cannot run is never shown as the chosen one, even when it is the saved choice.
    expect(rowFor('Astra unavailable second')).toHaveAttribute('aria-pressed', 'false');
  });

  // WHY: a 300+ model catalogue used to draw every matching row at once (~24,000 page elements for one letter); results now
  // share the draw-50-then-grow-on-scroll window every other long list uses.
  it('draws one chunk of a 400-model search and grows it on scroll', async () => {
    const io = installFiringIntersectionObserver();
    try {
      world.providers = [{ id: 'astra', type: 'openrouter', label: 'Astra', ready: true }];
      world.catalog = Array.from({ length: 400 }, (_, i) => ({ id: `astra-${i}`, providerId: 'astra', label: `Astra Model ${i}` }));
      installBridge();
      render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
      await openPanel();
      await typeSearch('a');
      await waitFor(() => expect(modelRows()).toHaveLength(REVEAL_CHUNK));
      act(() => io.fireAll());
      await waitFor(() => expect(modelRows()).toHaveLength(REVEAL_CHUNK * 2));
    } finally { io.restore(); }
  });
});

describe('choosing and starring a model', () => {
  it('a row hands back its choice and closes the list; a greyed row cannot be picked; stars survive a reopen', async () => {
    world.providers = [
      { id: 'p1', type: 'openrouter', label: 'Provider One', ready: true },
      { id: 'p2', type: 'openrouter', label: 'Provider Two', ready: false },
    ];
    world.catalog = [
      { id: 'm1', providerId: 'p1', label: 'Mode One' },
      { id: 'm2', providerId: 'p2', label: 'Mode Two' },
    ];
    installBridge();
    const onSelect = vi.fn();
    const view = render(<ModelPicker value={null} onSelect={onSelect} includeClaude={false} />);
    await openPanel();
    await typeSearch('Mode');
    await waitFor(() => expect(rowNames()).toEqual(['Mode One', 'Mode Two']));

    fireEvent.click(rowFor('Mode Two')!);
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^favou?rite Mode One/i }));
    expect(localStorage.getItem('youcoded-model-favorites')).toContain('p1:m1');
    fireEvent.click(screen.getByRole('button', { name: /^unfavou?rite Mode One/i }));
    expect(JSON.parse(localStorage.getItem('youcoded-model-favorites')!)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /^favou?rite Mode One/i }));

    fireEvent.click(rowFor('Mode One')!);
    expect(onSelect).toHaveBeenCalledWith(
      { runtime: 'native', providerId: 'p1', modelId: 'm1' },
      { provider: 'Provider One', model: 'Mode One' },
    );
    expect(screen.queryByLabelText('Search all models')).toBeNull();

    view.unmount();
    const onManage = vi.fn();
    render(<ModelPicker value={{ runtime: 'native', providerId: 'p1', modelId: 'm1' }} onSelect={onSelect} includeClaude={false} onManageModels={onManage} />);
    // The closed button names the chosen model and where it comes from.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent(/Mode One.*Provider One/));
    await openPanel();
    await waitFor(() => expect(rowNames()).toEqual(['Mode One']));
    fireEvent.click(screen.getByRole('button', { name: /manage models/i }));
    expect(onManage).toHaveBeenCalledTimes(1);
  });

  it('the filters narrow a search by source and to models that run on this device, and clear again', async () => {
    world.providers = [
      { id: 'p1', type: 'openrouter', label: 'Provider One', ready: true },
      { id: 'p2', type: 'local-engine', label: 'Local Engine', ready: true },
    ];
    world.catalog = [
      { id: 'm1', providerId: 'p1', label: 'Mode One' },
      { id: 'm2', providerId: 'p2', label: 'Mode Two' },
    ];
    installBridge();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();
    await typeSearch('Mode');
    // A model downloaded on this computer is listed first.
    await waitFor(() => expect(rowNames()).toEqual(['Mode Two', 'Mode One']));
    fireEvent.click(screen.getByRole('button', { name: /filter and sort/i }));
    const source = await screen.findByRole('group', { name: /source/i });
    const chip = (group: HTMLElement) => group.querySelectorAll('button');

    fireEvent.click(chip(source)[0]); // the first listed source
    await waitFor(() => expect(rowNames()).toEqual(['Mode One']));
    fireEvent.click(chip(source)[0]);
    await waitFor(() => expect(rowNames()).toEqual(['Mode Two', 'Mode One']));
    fireEvent.click(chip(screen.getByRole('group', { name: /show/i }))[0]); // only models that run on this device
    await waitFor(() => expect(rowNames()).toEqual(['Mode Two']));
  });
});

// WHY (master, 2026-12-14): clicking a filter chip with no search typed showed "No favorites yet" — the chips only
// narrowed the favourites+bands pool, so a provider whose models were never starred looked empty. A chip is a filter
// intent: it reaches the whole catalogue, favourites still sorting first.
describe('a filter chip reaches every model, not just favourites', () => {
  // WHY not inlineRows(): the inline layout draws no portal marker, so the rows are ordinary descendants of the body.
  const inlineRows = () => [...document.querySelectorAll('button')]
    .filter((b) => b.textContent?.includes(' · '))
    .map((b) => (b.textContent ?? '').split(' · ')[0].replace(/\s+/g, ' ').trim());
  const emptyFavoritesNotice = () => screen.queryByText(/no favorites yet/i);
  const twoModels = () => { world.providers = [OR]; world.catalog = [
    { id: '~openai/gpt-5', providerId: 'or', label: 'GPT-5' },
    { id: '~qwen/qwen-3', providerId: 'or', label: 'Qwen 3' },
  ]; installBridge(); };
  const openFilters = async () => {
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} defaultOpen layout="inline" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Filter and sort' }));
  };

  it('a source chip lists that provider\'s unstarred models instead of the empty-favourites message', async () => {
    twoModels();
    await openFilters();
    fireEvent.click(await screen.findByRole('button', { name: 'OpenRouter' }));
    await waitFor(() => expect(inlineRows().sort()).toEqual(['GPT-5', 'Qwen 3']));
    expect(emptyFavoritesNotice()).toBeNull();
  });

  it('keeps favourites sorting first inside a chip\'s full-provider result', async () => {
    twoModels();
    localStorage.setItem('youcoded-model-favorites', JSON.stringify(['or:~qwen/qwen-3']));
    await openFilters();
    fireEvent.click(await screen.findByRole('button', { name: 'OpenRouter' }));
    await waitFor(() => expect(inlineRows()).toEqual(['Qwen 3', 'GPT-5']));
  });

  it('a chip whose filter matches nothing shows no rows and not the empty-favourites message', async () => {
    // A recommended row exists but is not local, so "Runs on this device" matches nothing.
    world.providers = [OR]; world.catalog = [{ id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek Pro' }]; installBridge();
    await openFilters();
    fireEvent.click(await screen.findByRole('button', { name: 'Runs on this device' }));
    await waitFor(() => expect(inlineRows()).toEqual([]));
    expect(emptyFavoritesNotice()).toBeNull();
  });
});

describe('the recommended models in the default list', () => {
  const LUNA = { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' };
  const DEEPSEEK = { id: '~deepseek/deepseek-pro-latest', providerId: 'or', label: 'DeepSeek: DeepSeek Pro Latest' };
  const GPT5 = { id: 'openai/gpt-5', providerId: 'or', label: 'GPT-5' };

  // Each row is one install: its providers and catalogue, what is starred or hidden, and the exact rows shown in order.
  // `absent` rows are ordinary rows a band replaced or refused: they must not appear anywhere.
  it.each<{
    label: string; providers: any[]; catalog: any[]; favorites?: string[]; hidden?: boolean; includeClaude?: boolean;
    rows: string[]; absent?: string[];
  }>([
    { label: 'plan models, then recommendations, with no favourites; ordinary catalogue rows stay out',
      providers: [OR, GPT_PLAN], catalog: [LUNA, DEEPSEEK, GPT5], includeClaude: false,
      rows: ['GPT-5.6 Luna', 'DeepSeek: DeepSeek Pro Latest'] },
    { label: 'a starred ordinary model sits above every band',
      providers: [OR, GPT_PLAN], catalog: [LUNA, DEEPSEEK, GPT5], favorites: ['or:openai/gpt-5'], includeClaude: false,
      rows: ['GPT-5', 'GPT-5.6 Luna', 'DeepSeek: DeepSeek Pro Latest'] },
    { label: 'a starred banded row is lifted above the other bands',
      providers: [OR, GPT_PLAN], catalog: [LUNA, DEEPSEEK], favorites: ['or:~deepseek/deepseek-pro-latest'], includeClaude: false,
      rows: ['DeepSeek: DeepSeek Pro Latest', 'GPT-5.6 Luna'] },
    { label: 'with Claude Code included the whole ladder is aliases, plan, recommendations',
      providers: [OR, GPT_PLAN], catalog: [LUNA, DEEPSEEK],
      rows: ['Haiku', 'Sonnet', 'Opus', 'Fable', 'GPT-5.6 Luna', 'DeepSeek: DeepSeek Pro Latest'] },
    // Luna and Terra stand down (the plan lists them); Sol has no plan row so its OpenRouter endpoint stays.
    { label: 'the plan replaces only the gpt recommendations, family by family',
      providers: [GPT_PLAN, OR], includeClaude: false,
      catalog: [
        { id: 'gpt-5.6-luna', providerId: 'chatgpt', label: 'GPT-5.6 Luna' },
        { id: 'gpt-5.6-terra', providerId: 'chatgpt', label: 'GPT-5.6 Terra' },
        { id: '~openai/gpt-luna-latest', providerId: 'or', label: 'OpenAI: GPT Luna Latest' },
        { id: '~openai/gpt-terra-latest', providerId: 'or', label: 'OpenAI: GPT Terra Latest' },
        { id: '~openai/gpt-sol-latest', providerId: 'or', label: 'OpenAI: GPT Sol Latest' },
        DEEPSEEK,
      ],
      rows: ['GPT-5.6 Luna', 'GPT-5.6 Terra', 'OpenAI: GPT Sol Latest', 'DeepSeek: DeepSeek Pro Latest'],
      absent: ['OpenAI: GPT Luna Latest', 'OpenAI: GPT Terra Latest'] },
    // WHY: plan versions are live catalogue data; lookalikes must not crowd the band or suppress another family's fallback.
    { label: 'a new plan generation replaces only its matching OpenRouter family',
      providers: [GPT_PLAN, OR], includeClaude: false,
      catalog: [
        { id: 'gpt-6-luna', providerId: 'chatgpt', label: 'GPT-6 Luna' },
        { id: 'gpt-6-sol', providerId: 'chatgpt', label: 'GPT-6 Sol' },
        { id: 'gpt-console', providerId: 'chatgpt', label: 'GPT Console' },
        { id: '~openai/gpt-luna-latest', providerId: 'or', label: 'GPT Luna Latest' },
        { id: '~openai/gpt-sol-latest', providerId: 'or', label: 'GPT Sol Latest' },
        { id: '~openai/gpt-terra-latest', providerId: 'or', label: 'GPT Terra Latest' },
      ],
      rows: ['GPT-6 Luna', 'GPT-6 Sol', 'GPT Terra Latest'] },
    { label: 'a plan family with no OpenRouter twin still appears in the plan band',
      providers: [GPT_PLAN, OR], includeClaude: false,
      catalog: [{ id: 'gpt-5.6-astra', providerId: 'chatgpt', label: 'GPT-5.6 Astra' }, DEEPSEEK],
      rows: ['GPT-5.6 Astra', 'DeepSeek: DeepSeek Pro Latest'] },
    { label: 'an uncurated OpenRouter claude row is not banded',
      providers: [OR], includeClaude: false,
      catalog: [{ id: '~anthropic/claude-sonnet-latest', providerId: 'or', label: 'Anthropic: Claude Sonnet Latest' }, DEEPSEEK],
      rows: ['DeepSeek: DeepSeek Pro Latest'], absent: ['Anthropic: Claude Sonnet Latest'] },
    { label: 'a provider this install does not have contributes no recommended rows',
      providers: [GPT_PLAN], catalog: [LUNA, DEEPSEEK], includeClaude: false, rows: ['GPT-5.6 Luna'] },
    { label: 'the setting hides the bands but not favourites',
      providers: [OR, GPT_PLAN], catalog: [LUNA, DEEPSEEK, GPT5], favorites: ['or:openai/gpt-5'], hidden: true, includeClaude: false,
      rows: ['GPT-5'] },
  ])('$label', async ({ providers, catalog, favorites, hidden, includeClaude, rows, absent = [] }) => {
    world.providers = providers;
    world.catalog = catalog;
    installBridge();
    if (favorites) localStorage.setItem('youcoded-model-favorites', JSON.stringify(favorites));
    if (hidden) localStorage.setItem('youcoded-recommended-models-hidden', '1');
    render(<ModelPicker value={null} onSelect={noop} includeClaude={includeClaude} />);
    await openPanel();

    await waitFor(() => expect(rowNames()).toEqual(rows));
    for (const name of absent) expect(rowFor(name)).toBeUndefined();
    if (favorites) {
      const starred = favorites[0].split(':')[1];
      const row = catalog.find((c) => c.id === starred);
      expect(screen.getByRole('button', { name: new RegExp(`unfavou?rite ${row.label}`, 'i') })).toHaveAttribute('aria-pressed', 'true');
    }
  });

  it('hiding the recommendations, read again on open, empties the list but search still reaches everything', async () => {
    world.providers = [OR, GPT_PLAN];
    world.catalog = [LUNA, DEEPSEEK];
    installBridge();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    // WHY: Settings keeps this picker mounted while its neighbouring toggle writes the preference; opening must read the latest.
    localStorage.setItem('youcoded-recommended-models-hidden', '1');
    await openPanel();

    expect(await screen.findByText(/favorites/i)).toBeInTheDocument();
    expect(modelRows()).toHaveLength(0);
    await typeSearch('luna');
    await waitFor(() => expect(rowNames()).toEqual(['GPT-5.6 Luna']));
  });

  it('with the recommendations showing there is no empty message', async () => {
    world.providers = [OR];
    world.catalog = [DEEPSEEK];
    installBridge();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();
    await waitFor(() => expect(rowNames()).toEqual(['DeepSeek: DeepSeek Pro Latest']));
    expect(screen.queryByText(/favorites/i)).toBeNull();
  });
});

describe('the picker inside a dialog', () => {
  beforeEach(() => { installBridge(); });

  // Two bugs found on 2026-09-26 in the Model & effort dialog, which hosts this picker above Effort and Fast mode.
  it('pressing another control in the dialog leaves the list open, and Filter and sort opens its filters', async () => {
    render(
      <div>
        <ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={noop} includeClaude defaultOpen layout="inline" />
        <button type="button">Low</button>
      </div>,
    );
    const search = await searchBox();
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Low' }));
    // The same element, not a rebuilt one: a collapse-and-reopen would lose the pointer's target mid-click.
    expect(await searchBox()).toBe(search);

    fireEvent.click(screen.getByRole('button', { name: /filter and sort/i }));
    expect(await screen.findByRole('group', { name: /source/i })).toBeInTheDocument();
  });

  it('a Claude Code chat lists its four models with no search box, then a Manage row that opens the providers', async () => {
    const onManage = vi.fn();
    render(<ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={noop} includeClaude includeNative={false}
      defaultOpen layout="flat" hideSearch onManageModels={onManage} />);
    const manage = await screen.findByRole('button', { name: /manage models/i });
    expect(rowNames()).toEqual(['Haiku', 'Sonnet', 'Opus', 'Fable']);
    expect(screen.queryByRole('textbox', { name: 'Search all models' })).toBeNull();
    fireEvent.click(manage);
    expect(onManage).toHaveBeenCalledTimes(1);
  });
});

describe('which models this screen offers', () => {
  const NATIVE = 'Nimbus Native One';
  beforeEach(() => {
    world.providers = [{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }];
    world.catalog = [{ id: 'nimbus-1', providerId: 'cloud', label: NATIVE }];
  });
  const inline = (props: Partial<React.ComponentProps<typeof ModelPicker>> = {}) =>
    render(<ModelPicker value={null} onSelect={noop} defaultOpen layout="inline" {...props} />);

  it("the computer's own window lists the app's native models next to Claude Code's", async () => {
    installBridge({ capabilities: DESKTOP_WINDOW_CAPABILITIES });
    inline();
    await typeSearch('Nimbus');
    await waitFor(() => expect(rowNames()).toEqual([NATIVE]));
  });

  it('a screen that cannot run them lists Claude Code models only, even when searched for by name', async () => {
    const bridge = installBridge({ capabilities: REMOTE_SCREEN_CAPABILITIES });
    inline();
    await waitFor(() => expect(bridge.catalogCalls()).toBeGreaterThan(0));
    await typeSearch('Nimbus');
    expect(rowFor(NATIVE)).toBeUndefined();
    await typeSearch('Sonnet');
    expect(rowNames()).toEqual(['Sonnet']);
  });

  it('a phone watching a current computer (which says it can run native chats) is offered them too', async () => {
    installBridge({ capabilities: { ...REMOTE_SCREEN_CAPABILITIES, nativeSessions: true } });
    inline();
    await typeSearch('Nimbus');
    await waitFor(() => expect(rowFor(NATIVE)).toBeDefined());
    expect(screen.queryByText(/on your computer/i)).toBeNull();
  });

  describe('pickers that choose for the computer, on a phone', () => {
    it('a native-only picker marked as running on the computer lists native models', async () => {
      installBridge({ capabilities: REMOTE_SCREEN_CAPABILITIES });
      inline({ includeClaude: false, runsOn: 'host' });
      await typeSearch('Nimbus');
      await waitFor(() => expect(rowFor(NATIVE)).toBeDefined());
    });

    it('one that chooses what THIS screen runs says so in one sentence instead of showing nothing', async () => {
      const bridge = installBridge({ capabilities: REMOTE_SCREEN_CAPABILITIES });
      inline({ includeClaude: false });
      await waitFor(() => expect(bridge.catalogCalls()).toBeGreaterThan(0));
      expect(await screen.findByText(/on your computer/i)).toBeInTheDocument();
      expect(screen.queryByText(/how answers are powered/i)).toBeNull();
    });

    it('a saved native model this screen does not list shows its friendly name, not the bare id', async () => {
      installBridge({ capabilities: REMOTE_SCREEN_CAPABILITIES });
      render(<ModelPicker value={{ runtime: 'native', providerId: 'cloud', modelId: 'nimbus-1' }} onSelect={noop} />);
      expect(await screen.findByRole('button', { name: /^Model:/ })).toHaveTextContent(new RegExp(`${NATIVE} · Cloud`));
    });
  });
});

describe('an empty search offers to check for new models', () => {
  const ONE = { id: 'a/one', providerId: 'openrouter', label: 'One' };
  const searchNothing = async () => {
    await openPanel();
    await typeSearch('zzzz');
  };
  const check = () => screen.findByRole('button', { name: /check for new models/i });
  beforeEach(() => {
    world.providers = [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }];
    world.catalog = [ONE];
  });

  it('asks once, then says the list is up to date and offers nothing more', async () => {
    const refreshCatalog = vi.fn().mockResolvedValue({ added: 0, failed: [] });
    installBridge({ refreshCatalog });
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await searchNothing();
    fireEvent.click(await check());
    expect(await screen.findByText(/up to date/i)).toBeInTheDocument();
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /check for new models/i })).toBeNull();
  });

  it('names a source it could not reach, and a model that arrived is then found by the same search', async () => {
    const refreshCatalog = vi.fn().mockResolvedValueOnce({ added: 0, failed: ['OpenRouter'] })
      .mockImplementationOnce(async () => { world.catalog = [ONE, { id: 'a/zzzz', providerId: 'openrouter', label: 'Zzzz Fresh' }]; return { added: 1, failed: [] }; });
    installBridge({ refreshCatalog });
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await searchNothing();
    fireEvent.click(await check());
    expect(await screen.findByText(/OpenRouter/)).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    await waitFor(() => expect(rowNames()).toEqual(['Zzzz Fresh']));
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
  });

  it('no button where the bridge cannot refresh', async () => {
    installBridge();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await searchNothing();
    await waitFor(() => expect(screen.queryByText(/loading/i)).toBeNull());
    expect(screen.queryByRole('button', { name: /check for new models/i })).toBeNull();
    expect(modelRows()).toHaveLength(0);
  });

  it('a phone paired to an older computer: the button goes away, with no error', async () => {
    installBridge({ refreshCatalog: vi.fn().mockRejectedValue(Object.assign(new Error('remote-unsupported'), { code: 'REMOTE_UNSUPPORTED' })) });
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await searchNothing();
    fireEvent.click(await check());
    await waitFor(() => expect(screen.queryByRole('button', { name: /check for new models|checking/i })).toBeNull());
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });
});

describe('changing Effort and Fast mode in the dialog', () => {
  const toasts: string[] = [];
  const on = (e: Event) => toasts.push((e as CustomEvent).detail.message);
  const sent: string[] = [];
  beforeEach(() => {
    toasts.length = 0; sent.length = 0;
    resetFailureDedupeForTests();
    window.addEventListener(APP_NOTICE_EVENT, on);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => window.removeEventListener(APP_NOTICE_EVENT, on));

  function mount(set: ReturnType<typeof vi.fn>, fast = false) {
    installBridge();
    (window as any).claude.modes = { get: vi.fn().mockResolvedValue({ fast, effort: 'auto' }), set };
    render(<ModelPickerPopup open onClose={noop} sessionId="s1" currentModel={'opus' as any} onSelectModel={noop}
      sendPtyCommand={(c: string) => { sent.push(c); return true; }} />);
  }
  const level = (name: RegExp) => screen.findByRole('tab', { name }).catch(() => screen.findByRole('button', { name }));

  it('an effort save that fails snaps back to the real value and says so', async () => {
    mount(vi.fn().mockRejectedValue(new Error('disk full')));
    fireEvent.click(await level(/^high$/i));
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toMatch(/effort/i);
    await waitFor(async () => expect(await level(/^auto$/i)).toHaveAttribute('aria-selected', 'true'));
    // Claude Code was told the new level, then told the real one again, so it and the screen agree.
    expect(sent).toEqual(['/effort high\r', '/effort auto\r']);
  });

  it('a Claude Code chat lists its models with the current one chosen, plus effort; a native chat has neither effort nor Fast mode', async () => {
    installBridge();
    (window as any).claude.modes = { get: vi.fn().mockResolvedValue({ fast: false, effort: 'auto' }), set: vi.fn() };
    const view = render(<ModelPickerPopup open onClose={noop} sessionId="s1" currentModel="sonnet" onSelectModel={noop} sendPtyCommand={() => true} />);
    await level(/^high$/i);
    // WHY waitFor: the list inside the dialog loads its own rows after the dialog itself has opened.
    await waitFor(() => expect(rowNames()).toEqual(['Haiku', 'Sonnet', 'Opus', 'Fable']));
    expect(rowFor('Sonnet')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByLabelText('Search all models')).toBeNull();
    view.unmount();

    world.providers = [{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }];
    world.catalog = [{ id: 'n1', providerId: 'cloud', label: 'Native One' }];
    (window as any).claude.native = { sessionsList: async () => [] };
    render(<ModelPickerPopup open onClose={noop} sessionId="s1" currentModel={null} provider="native" onSelectModel={noop} sendPtyCommand={() => true} />);
    await typeSearch('One');
    await waitFor(() => expect(rowNames()).toEqual(['Native One']));
    expect(screen.queryByRole('tab', { name: /^high$/i })).toBeNull();
    expect(screen.queryByRole('switch', { name: /fast/i })).toBeNull();
  });

  it('Max effort cannot be chosen on a model that does not support it', async () => {
    mount(vi.fn().mockResolvedValue(undefined));
    expect(await level(/^max$/i)).toBeDisabled();
  });

  it('an effort save that works stays on the new value and says nothing', async () => {
    mount(vi.fn().mockResolvedValue(undefined));
    fireEvent.click(await level(/^high$/i));
    await waitFor(async () => expect(await level(/^high$/i)).toHaveAttribute('aria-selected', 'true'));
    // settle: nothing further may be announced after a good save.
    await new Promise((r) => setTimeout(r, 20));
    expect(toasts).toHaveLength(0);
    expect(sent).toEqual(['/effort high\r']);
  });

  it('a late failure of the first save does not overwrite the second choice', async () => {
    let failFirst: (e: Error) => void = () => {};
    const set = vi.fn()
      .mockImplementationOnce(() => new Promise((_, rej) => { failFirst = rej; }))
      .mockResolvedValueOnce(undefined);
    mount(set);
    fireEvent.click(await level(/^high$/i));
    fireEvent.click(await level(/^low$/i));
    failFirst(new Error('late'));
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(await level(/^low$/i)).toHaveAttribute('aria-selected', 'true');
    expect(sent).toEqual(['/effort high\r', '/effort low\r']);
  });

  it('turning Fast mode off snaps back to ON and says so when the save fails', async () => {
    mount(vi.fn().mockRejectedValue(new Error('disk full')), true);
    const sw = await screen.findByRole('switch', { name: /fast/i });
    await waitFor(() => expect(sw).toBeChecked());
    fireEvent.click(sw);
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toMatch(/fast/i);
    await waitFor(() => expect(sw).toBeChecked());
    expect(sent).toEqual(['/fast off\r', '/fast on\r']);
  });
});

// Destin, 2026-12-14, on his iPhone: tapping the model search made the keyboard appear and "close" the panel. Measured on
// the phone, it never closed: the page does not resize for the keyboard, so the panel opened BELOW the Model button, where
// the keyboard then sat. The panel must be placed by the VISIBLE height (visualViewport), not the layout height.
describe('the list is placed in the visible area when a keyboard shortens it', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('opens upward when the keyboard leaves no room below the button, and moves when the visible area changes', async () => {
    installBridge();
    const listeners = new Set<() => void>();
    const vv = { height: 800, offsetTop: 0, addEventListener: (_: string, f: () => void) => listeners.add(f), removeEventListener: (_: string, f: () => void) => listeners.delete(f) };
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    const rect = { top: 300, bottom: 340, left: 20, right: 360, width: 340, height: 40, x: 20, y: 300, toJSON: () => ({}) };
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
    try {
      render(<ModelPicker value={null} onSelect={noop} />);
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

describe('an empty list says why, and what to do', () => {
  const openRouter = () => { world.providers = [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }]; };
  const picker = () => render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);

  it('a model app on this computer with no models is named, not told to come back online', async () => {
    world.providers = [{ id: 'p1', type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', ready: true }];
    installBridge();
    picker();
    await openPanel();
    expect(await screen.findByText(/No models from Ollama/)).toBeInTheDocument();
    expect(screen.queryByText(/back online/i)).toBeNull();
  });

  it('blames the connection only when the computer says it is offline', async () => {
    openRouter();
    installBridge();
    (window.claude as any).network = { check: vi.fn(async () => ({ online: false })) };
    picker();
    await openPanel();
    expect(await screen.findByText(/back online/)).toBeInTheDocument();
    cleanup();

    installBridge();
    const check = vi.fn(async () => ({ online: true }));
    (window.claude as any).network = { check };
    picker();
    await openPanel();
    await screen.findByText(/could not be loaded/);
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect(screen.queryByText(/back online/)).toBeNull();
  });

  it('Try again asks for the lists again, not only the saved copy', async () => {
    openRouter();
    const refreshCatalog = vi.fn(async () => {
      world.catalog = [{ id: 'm1', providerId: 'openrouter', label: 'Model One' }];
      return { added: 1, failed: [] };
    });
    installBridge({ refreshCatalog });
    picker();
    await openPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(/could not be loaded/)).toBeNull());
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('offers to type a model name without searching first when nothing else can be picked', async () => {
    world.providers = [{ id: 'mine', type: 'openai-compatible', label: 'Mine', ready: true }];
    installBridge();
    picker();
    await openPanel();
    expect(await screen.findByRole('button', { name: /Type a model name.*Mine/ })).toBeInTheDocument();
  });
});

describe('opening, waiting and switching', () => {
  it('puts the cursor in the search box when the list opens', async () => {
    installBridge();
    render(<ModelPicker value={null} onSelect={noop} />);
    await openPanel();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Search all models' })).toHaveFocus());
  });

  it('keeps Manage models inside the scrolling list, as its last row', async () => {
    installBridge();
    render(<ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={noop} includeClaude includeNative={false}
      defaultOpen layout="flat" hideSearch onManageModels={noop} />);
    const manage = await screen.findByRole('button', { name: /manage models/i });
    const scroller = manage.closest('.overflow-y-auto');
    expect(scroller).not.toBeNull();
    expect(scroller!.lastElementChild).toBe(manage);
  });

  it('lists a model that is still downloading with its progress, instead of "no providers set up"', async () => {
    let progress: (p: any) => void = () => {};
    let subscriptions = 0;
    const download = { downloadId: 'd1', repo: 'a/9b', quant: 'Q4', state: 'downloading', receivedBytes: 38, totalBytes: 100, parts: 1, currentPart: 1 };
    installBridge();
    (window.claude as any).models = {
      onDownloadProgress: (cb: any) => { progress = cb; subscriptions += 1; return () => {}; },
      installed: vi.fn(async () => [{ id: 'Qwen3.5-9B-Q4', quant: 'Q4', status: 'unfinished', download }]),
    };
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} />);
    await openPanel();
    expect(await screen.findByText('Downloading 38%')).toBeInTheDocument();
    expect(screen.getByText('Qwen3.5 9B')).toBeInTheDocument();
    expect(screen.queryByText(/how answers are powered/i)).toBeNull();
    // The list's own listener is the second one, added once a download is on screen.
    await vi.waitFor(() => expect(subscriptions).toBeGreaterThan(1));
    act(() => progress({ ...download, receivedBytes: 40 }));
    expect(screen.getByText('Downloading 40%')).toBeInTheDocument();
  });

  const mine = () => {
    world.providers = [{ id: 'mine', type: 'openai-compatible', label: 'Mine', ready: true }];
    world.catalog = [{ id: 'small', providerId: 'mine', label: 'Small One' }, { id: 'big', providerId: 'mine', label: 'Big One' }];
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: queueBrowserStorage() });
    installBridge();
  };
  const value = (modelId: string): ModelChoice => ({ runtime: 'native', providerId: 'mine', modelId });

  it('keeps the model switched away from in the list, with no search', async () => {
    mine();
    // A curated catalogue, so only recent use can list the other row.
    world.providers = [{ id: 'mine', type: 'openrouter', label: 'Mine', ready: true }];
    const view = render(<ModelPicker value={value('small')} onSelect={noop} includeClaude={false} />);
    await openPanel();
    expect(screen.queryByRole('button', { name: /Big One/ })).toBeNull();
    await typeSearch('one');
    fireEvent.click(await screen.findByRole('button', { name: /^Big One/ }));
    view.rerender(<ModelPicker value={value('big')} onSelect={noop} includeClaude={false} />);
    await openPanel();
    expect(await screen.findByRole('button', { name: /^Small One/ })).toBeInTheDocument();
  });

  it('a search naming an outside agent says it can be handed tasks', async () => {
    mine();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} onManageModels={noop} />);
    await openPanel();
    await typeSearch('codex');
    expect(await screen.findByText(/Codex program/)).toBeInTheDocument();
    await typeSearch('code'); // part of many model names, not a program's
    expect(screen.queryByText(/program\? Your assistant/)).toBeNull();
  });

  it('makes a greyed model\'s "Sign in to use" the link to where you sign in', async () => {
    world.providers = [{ id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT', ready: false, enabled: true }];
    world.catalog = [{ id: 'gpt-x', providerId: 'chatgpt', label: 'GPT X' }];
    installBridge();
    const onManage = vi.fn();
    render(<ModelPicker value={null} onSelect={noop} includeClaude={false} defaultOpen layout="flat" hideSearch onManageModels={onManage} />);
    fireEvent.click(await screen.findByRole('button', { name: 'ChatGPT: Sign in to use' }));
    expect(onManage).toHaveBeenCalled();
  });
});
