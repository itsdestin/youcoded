// @vitest-environment jsdom
// The Resume browser with window.claude mocked, driving the real viewport hook through window.matchMedia
// (ResumeBrowser-filter-row.test.tsx mocks that hook file-wide).
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Counts card renders: every list card with a recorded model resolves its brand
// once per render, keyed by a model id unique to that card.
const brandCalls = vi.hoisted(() => new Map<string, number>());
vi.mock('../src/renderer/components/provider-brand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/components/provider-brand')>();
  return {
    ...actual,
    resolveModelBrand: (modelId: string, providerType?: any) => {
      brandCalls.set(modelId, (brandCalls.get(modelId) ?? 0) + 1);
      return actual.resolveModelBrand(modelId, providerType);
    },
  };
});

import ResumeBrowser from '../src/renderer/components/ResumeBrowser';
import { claudeAliasForModelId, isPlaceholderModelId } from '../src/shared/model-ids';
import { COPY } from '../src/shared/chatsearch-refs';
import { previewPage } from './helpers/preview-page';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { setConnectionMode } from '../src/renderer/platform';

beforeAll(() => {
  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(cleanup);

// jsdom has no matchMedia (read as "wide"); a section that stubs it removes the stub when it ends.
const restoreViewport = () => { delete (window as any).matchMedia; };

// An expanded Claude Code row's model dropdown prefills with what that conversation ran on, not the
// app-wide default; the cases that must still fall back are pinned too.
describe('model prefill for Claude Code rows', () => {
  // The SINGLE-COLUMN layout (phone, narrow, Android), where a card expands its resume controls. Without
  // this stub jsdom reads as wide, where cards never expand.
  beforeAll(() => {
    (window as any).matchMedia = (q: string) => ({
      matches: q === '(max-width: 639.98px)',
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterAll(restoreViewport);

  // One ready native provider so the picker's catalog fetch resolves normally;
  // no CC row ever reads it.
  const PROVIDERS = [
    { id: 'ulid-openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true },
  ];
  const CATALOG = [{ id: 'anthropic/claude-sonnet-4.5', providerId: 'ulid-openrouter', label: 'Claude Sonnet 4.5' }];

  function ccRow(overrides: Record<string, unknown> = {}) {
    return {
      sessionId: 'cc-1',
      name: 'CC Chat',
      projectSlug: 'proj',
      projectPath: '/tmp/proj',
      lastModified: Date.now(),
      size: 200,
      provider: 'claude',
      ...overrides,
    };
  }

  function mockWindowClaude(sessions: any[]) {
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // these tests model the computer's own window
      session: {
        browse: vi.fn().mockResolvedValue(sessions),
        setFlag: vi.fn().mockResolvedValue({ ok: true }),
        setTag: vi.fn().mockResolvedValue({ ok: true }),
        setNote: vi.fn().mockResolvedValue({ ok: true }),
      },
      tags: { list: vi.fn().mockResolvedValue([]) },
      providers: {
        catalog: vi.fn().mockResolvedValue(CATALOG),
        list: vi.fn().mockResolvedValue(PROVIDERS),
      },
      on: {},
    };
  }

  const expandRow = async (name: string) => fireEvent.click(await screen.findByText(name));

  /** The alias the Resume click actually forwards — 4th positional arg. */
  const forwardedAlias = (onResume: ReturnType<typeof vi.fn>) => onResume.mock.calls[0][3];

  async function resumeAndReadAlias(onResume: ReturnType<typeof vi.fn>) {
    fireEvent.click(await screen.findByRole('button', { name: 'Resume session' }));
    await waitFor(() => expect(onResume).toHaveBeenCalled());
    return forwardedAlias(onResume);
  }

  describe('claudeAliasForModelId', () => {
    it('maps every family, dated or not, to the alias the picker offers', () => {
      expect(claudeAliasForModelId('claude-opus-5')).toBe('opus[1m]');
      expect(claudeAliasForModelId('claude-opus-4-5-20251101')).toBe('opus[1m]');
      expect(claudeAliasForModelId('claude-sonnet-4-6')).toBe('sonnet');
      expect(claudeAliasForModelId('claude-haiku-4-5-20251001')).toBe('haiku');
      expect(claudeAliasForModelId('claude-fable-5')).toBe('fable');
      // A transcript sometimes records the bare alias the user typed.
      expect(claudeAliasForModelId('sonnet')).toBe('sonnet');
      expect(claudeAliasForModelId('OPUS')).toBe('opus[1m]');
    });

    it('returns null for anything outside the four families', () => {
      // `<synthetic>` should never reach here (every caller drops it first), but
      // the mapping must not invent a pick if one ever does.
      expect(claudeAliasForModelId('<synthetic>')).toBeNull();
      expect(claudeAliasForModelId('gpt-5.6-sol')).toBeNull();
      expect(claudeAliasForModelId('')).toBeNull();
      expect(claudeAliasForModelId('   ')).toBeNull();
    });
  });

  describe('isPlaceholderModelId', () => {
    it('matches CC placeholders, padded or not, and nothing else', () => {
      expect(isPlaceholderModelId('<synthetic>')).toBe(true);
      expect(isPlaceholderModelId('  <synthetic>  ')).toBe(true);
      expect(isPlaceholderModelId('<>')).toBe(true);
      expect(isPlaceholderModelId('claude-opus-5')).toBe(false);
      expect(isPlaceholderModelId('')).toBe(false);
      // Not a placeholder just because it CONTAINS brackets.
      expect(isPlaceholderModelId('claude-opus-5<beta')).toBe(false);
    });
  });

  describe('ResumeBrowser — Claude Code model prefill', () => {
    beforeEach(() => { vi.clearAllMocks(); });

    it('opens on the model the row last ran on, not the app-wide default', async () => {
      const onResume = vi.fn();
      mockWindowClaude([ccRow({
        lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' },
      })]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />);
      await expandRow('CC Chat');

      // Visible without opening the dropdown — the trigger names the resolved pick.
      expect(await screen.findByRole('button', { name: /^Model:/ })).toHaveTextContent(/Opus/);
      expect(await resumeAndReadAlias(onResume)).toBe('opus[1m]');
    });

    it('falls back to the app-wide default when the row records no model', async () => {
      const onResume = vi.fn();
      mockWindowClaude([ccRow()]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="haiku" />);
      await expandRow('CC Chat');
      expect(await resumeAndReadAlias(onResume)).toBe('haiku');
    });

    it('falls back to the app-wide default for an unrecognised model id', async () => {
      const onResume = vi.fn();
      mockWindowClaude([ccRow({
        lastUsedModel: { modelId: '<synthetic>', providerType: 'claude-code', providerLabel: 'Claude Code' },
      })]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />);
      await expandRow('CC Chat');
      expect(await resumeAndReadAlias(onResume)).toBe('sonnet');
    });

    it('re-derives per row: collapsing an Opus row and expanding a Sonnet row does not carry Opus over', async () => {
      // The prefill lives in ONE piece of state shared by every card, so a stale
      // value leaking between rows is the obvious way this breaks.
      const onResume = vi.fn();
      mockWindowClaude([
        ccRow({ sessionId: 'cc-opus', name: 'Opus Chat', lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' } }),
        ccRow({ sessionId: 'cc-haiku', name: 'Haiku Chat', lastUsedModel: { modelId: 'claude-haiku-4-5-20251001', providerType: 'claude-code', providerLabel: 'Claude Code' } }),
      ]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />);

      await expandRow('Opus Chat');
      await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent(/Opus/));
      await expandRow('Opus Chat');   // collapse
      await expandRow('Haiku Chat');
      await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent(/Haiku/));
      expect(await resumeAndReadAlias(onResume)).toBe('haiku');
    });

    it('a manual pick still wins over the prefill', async () => {
      const onResume = vi.fn();
      mockWindowClaude([ccRow({
        lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' },
      })]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />);
      await expandRow('CC Chat');

      fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
      fireEvent.change(await screen.findByPlaceholderText('Search all models…'), { target: { value: 'Fable' } });
      fireEvent.click(await screen.findByText(/Fable/));
      expect(await resumeAndReadAlias(onResume)).toBe('fable');
    });

    it('a native row whose recorded id merely CONTAINS a family word does not set the CC alias', async () => {
      // `anthropic/claude-sonnet-4.5` on OpenRouter would map to 'sonnet' if the
      // gate on provider were dropped. A native row must forward the app default
      // in the CC-alias slot — the real pick rides the 8th arg as a binding.
      const onResume = vi.fn();
      mockWindowClaude([{
        sessionId: 'native-1', name: 'Native Chat', projectSlug: 'p', projectPath: '/tmp/p',
        lastModified: Date.now(), size: 10, provider: 'native', harnessId: 'assistant',
        lastUsedModel: { modelId: 'anthropic/claude-sonnet-4.5', providerType: 'openrouter', providerLabel: 'OpenRouter' },
      }]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="haiku" />);
      await expandRow('Native Chat');

      const resumeBtn = await screen.findByRole('button', { name: 'Resume session' });
      await waitFor(() => expect(resumeBtn).not.toBeDisabled());
      fireEvent.click(resumeBtn);
      await waitFor(() => expect(onResume).toHaveBeenCalled());
      expect(forwardedAlias(onResume)).toBe('haiku');
      expect(onResume.mock.calls[0][7]).toEqual({ providerId: 'ulid-openrouter', modelId: 'anthropic/claude-sonnet-4.5' });
    });
  });
});

// Speed: a click must not re-render every card several times or reread and reformat a conversation just
// viewed.
describe('speed', () => {
  beforeAll(() => {
    // Wide viewport, declared (narrow-viewport rule): the panel only exists there.
    (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
    Element.prototype.scrollIntoView = vi.fn();
    window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  });
  afterEach(() => { cleanup(); brandCalls.clear(); });
  afterAll(restoreViewport);

  const idFor = (i: number) => `a3f2aaaa-1111-4111-8111-${String(i).padStart(12, '0')}`;
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({
    sessionId: idFor(i),
    name: `Conversation ${i}`,
    projectSlug: 'proj',
    projectPath: '/tmp/youcoded',
    lastModified: Date.now() - i * 60_000,
    size: 200,
    provider: 'claude',
    lastUsedModel: { modelId: `model-for-row-${i}`, providerLabel: 'Test', providerType: 'anthropic' },
  }));

  function mockClaude(sessions: any[]) {
    const read = vi.fn(async (req: { id: string }) => previewPage(req.id, [`text of ${req.id}`]));
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // these tests model the computer's own window
      session: {
        browse: vi.fn().mockResolvedValue(sessions),
        setFlag: vi.fn().mockResolvedValue({ ok: true }),
        setTag: vi.fn().mockResolvedValue({ ok: true }),
        setNote: vi.fn().mockResolvedValue({ ok: true }),
        getMeta: vi.fn().mockResolvedValue({ tags: [], note: '' }),
      },
      tags: { list: vi.fn().mockResolvedValue([]) },
      providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
      chatsearch: { read },
      on: {},
    };
    return read;
  }

  const open = () => render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} defaultModel="sonnet" />);
  const readsOf = (read: ReturnType<typeof mockClaude>, id: string) => read.mock.calls.filter(([req]) => req.id === id).length;
  // The layer showing a conversation is the one not hidden.
  const isShown = (id: string) => {
    const text = screen.queryByText(`text of ${id}`);
    const layer = text?.closest('[style*="visibility"]') as HTMLElement | null;
    return !!layer && layer.style.visibility === 'visible';
  };

  describe('Resume browser — conversations kept built', () => {
    it('brings back a conversation read a moment ago without reading it again', async () => {
      const read = mockClaude(rows(3));
      open();
      fireEvent.click(await screen.findByText('Conversation 0'));
      await waitFor(() => expect(isShown(idFor(0))).toBe(true));
      fireEvent.click(screen.getByText('Conversation 1'));
      await waitFor(() => expect(isShown(idFor(1))).toBe(true));
      expect(isShown(idFor(0))).toBe(false);

      fireEvent.click(screen.getByText('Conversation 0'));
      await waitFor(() => expect(isShown(idFor(0))).toBe(true));
      expect(readsOf(read, idFor(0))).toBe(1);
    });

    it('starts reading a row the pointer rests on, so the click finds it ready', async () => {
      const read = mockClaude(rows(3));
      open();
      const card = (await screen.findByText('Conversation 2')).closest('.rounded-lg')!;
      fireEvent.pointerEnter(card, { pointerType: 'mouse' });
      await waitFor(() => expect(readsOf(read, idFor(2))).toBe(1));
      // Warming is silent: nothing is on screen until the row is picked.
      expect(isShown(idFor(2))).toBe(false);

      fireEvent.click(screen.getByText('Conversation 2'));
      await waitFor(() => expect(isShown(idFor(2))).toBe(true));
      expect(readsOf(read, idFor(2))).toBe(1);
    });

    // The empty space beside a card's name opens it too.
    it('opens a conversation from the empty space beside its name', async () => {
      mockClaude(rows(2));
      open();
      const nameControl = (await screen.findByText('Conversation 1')).closest('button')!;
      fireEvent.click(nameControl.parentElement!);
      await waitFor(() => expect(isShown(idFor(1))).toBe(true));
    });

    it('passes the row’s project folder so main can open the file without a lookup', async () => {
      const read = mockClaude(rows(1));
      open();
      fireEvent.click(await screen.findByText('Conversation 0'));
      await waitFor(() => expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: idFor(0), projectSlug: 'proj' })));
    });
  });

  describe('Resume browser — a click re-renders only the cards it changes', () => {
    it('leaves every card whose highlight did not move alone', async () => {
      mockClaude(rows(20));
      open();
      fireEvent.click(await screen.findByText('Conversation 0'));
      await waitFor(() => expect(isShown(idFor(0))).toBe(true));

      brandCalls.clear();
      fireEvent.click(screen.getByText('Conversation 1'));
      await waitFor(() => expect(isShown(idFor(1))).toBe(true));

      // Row 0 lost its highlight and row 1 gained it (and row 1 is drawn again
      // as the sheet's header card). Rows 2–19 changed nothing; before this they
      // re-rendered on every state change the click caused.
      for (let i = 2; i < 20; i++) expect(brandCalls.get(`model-for-row-${i}`) ?? 0).toBe(0);
      expect(brandCalls.get('model-for-row-1') ?? 0).toBeGreaterThan(0);
    });
  });

  // The list draws only what is near the screen (use-chunked-reveal): with a firing observer stub, 1,000
  // conversations open as one chunk and grow per sentinel hit.
  describe('Resume browser — a long history draws one chunk at a time', () => {
    let io: ReturnType<typeof installFiringIntersectionObserver>;
    beforeEach(() => { io = installFiringIntersectionObserver(); });
    afterEach(() => io.restore());

    const cardsDrawn = () => screen.queryAllByText(/^Conversation \d+$/).length;

    it('opens 1,000 conversations as one chunk of cards and draws more on scroll', async () => {
      mockClaude(rows(1000));
      open();
      await screen.findByText('Conversation 0');
      // Date headers share the window with cards, so a chunk holds at most
      // REVEAL_CHUNK cards, never the whole history.
      const first = cardsDrawn();
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThanOrEqual(REVEAL_CHUNK);

      act(() => io.fireAll());
      const second = cardsDrawn();
      expect(second).toBeGreaterThan(first);
      expect(second).toBeLessThanOrEqual(2 * REVEAL_CHUNK);
    });
  });
});

// Native resume always offers the provider-scoped model selector, prefilled from lastUsedModel only when
// that model is available on this device, and never launches without a choice.
describe('native resume', () => {
  const CATALOG = [
    { id: 'gpt-5', providerId: 'ulid-openrouter', label: 'GPT-5' },
    { id: 'claude-x', providerId: 'ulid-anthropic', label: 'Claude X' },
  ];
  const PROVIDERS = [
    { id: 'ulid-openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true },
    { id: 'ulid-anthropic', type: 'anthropic', label: 'Anthropic', enabled: true, builtIn: false, hasKey: true, ready: true },
  ];

  function nativeRow(overrides: Record<string, unknown> = {}) {
    return {
      sessionId: 'native-1',
      name: 'Native Chat',
      projectSlug: 'proj',
      projectPath: '/tmp/proj',
      lastModified: Date.now(),
      size: 100,
      provider: 'native',
      harnessId: 'assistant',
      ...overrides,
    };
  }

  function ccRow(overrides: Record<string, unknown> = {}) {
    return {
      sessionId: 'cc-1',
      name: 'CC Chat',
      projectSlug: 'proj2',
      projectPath: '/tmp/proj2',
      lastModified: Date.now(),
      size: 200,
      provider: 'claude',
      ...overrides,
    };
  }

  function mockWindowClaude(sessions: any[]) {
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // these tests model the computer's own window
      session: {
        browse: vi.fn().mockResolvedValue(sessions),
        setFlag: vi.fn().mockResolvedValue({ ok: true }),
        setTag: vi.fn().mockResolvedValue({ ok: true }),
        setNote: vi.fn().mockResolvedValue({ ok: true }),
      },
      tags: { list: vi.fn().mockResolvedValue([]) },
      providers: {
        catalog: vi.fn().mockResolvedValue(CATALOG),
        list: vi.fn().mockResolvedValue(PROVIDERS),
      },
      on: {},
    };
  }

  // Expands a row by clicking its name text (handleSelectSession).
  async function expandRow(name: string) {
    fireEvent.click(await screen.findByText(name));
  }

  /** The model list is behind a dropdown, so open the trigger before clicking a row. */
  async function openModelPicker() {
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    return screen.findByPlaceholderText('Search all models…');
  }

  describe('ResumeBrowser — native resume model selector', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('offers the model picker for a native row, listing every native model, and no CC skip-permissions control', async () => {
      mockWindowClaude([nativeRow()]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} />);
      await expandRow('Native Chat');

      // Searching (not the default favourites view) is what lists the catalogue.
      // Queried by ROLE because each row's text is split across two elements —
      // the model label and the " · <source>" span — so a text matcher misses it.
      await openModelPicker();
      const field = screen.getByPlaceholderText('Search all models…');

      fireEvent.change(field, { target: { value: 'GPT' } });
      expect(await screen.findByText(/GPT-5/)).toBeInTheDocument();

      fireEvent.change(field, { target: { value: 'Claude X' } });
      expect(await screen.findByText(/Claude X/)).toBeInTheDocument();
      // CC-only controls must NOT appear for a native row.
      expect(screen.queryByText('Skip permissions')).not.toBeInTheDocument();
    });

    it('prefill match auto-selects the matching model and enables Resume without any click', async () => {
      const onResume = vi.fn();
      mockWindowClaude([nativeRow({
        lastUsedModel: { modelId: 'gpt-5', providerType: 'openrouter', providerLabel: 'OpenRouter' },
      })]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} />);
      await expandRow('Native Chat');

      // THE point of this test: no interaction at all. The prefill resolves and
      // Resume enables without the dropdown ever being opened.
      const resumeBtn = await screen.findByRole('button', { name: 'Resume session' });
      await waitFor(() => expect(resumeBtn).not.toBeDisabled());
      // And the trigger names the resolved model, so the pick is visible unopened.
      await waitFor(() => expect(screen.getByText(/GPT-5/)).toBeInTheDocument());

      fireEvent.click(resumeBtn);
      expect(onResume).toHaveBeenCalledWith(
        'native-1', 'proj', '/tmp/proj',
        expect.anything(), expect.anything(), expect.anything(),
        'native',
        { providerId: 'ulid-openrouter', modelId: 'gpt-5' },
        'Native Chat',
      );
    });

    it('prefill miss leaves nothing selected and Resume disabled until a manual pick', async () => {
      const onResume = vi.fn();
      // modelId not present in the catalog at all — never substitute, never error.
      mockWindowClaude([nativeRow({
        lastUsedModel: { modelId: 'gpt-4-nonexistent', providerType: 'openrouter', providerLabel: 'OpenRouter' },
      })]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} />);
      await expandRow('Native Chat');

      // Nothing pre-selected — Resume stays disabled, unopened.
      const resumeBtn = await screen.findByRole('button', { name: 'Resume session' });
      expect(resumeBtn).toBeDisabled();

      // Manual pick enables Resume and flows through onResume as the 8th arg.
      await openModelPicker();
      fireEvent.change(screen.getByPlaceholderText('Search all models…'), { target: { value: 'Claude X' } });
      fireEvent.click(await screen.findByText(/Claude X/));
      await waitFor(() => expect(resumeBtn).not.toBeDisabled());
      fireEvent.click(resumeBtn);
      expect(onResume).toHaveBeenCalledWith(
        'native-1', 'proj', '/tmp/proj',
        expect.anything(), expect.anything(), expect.anything(),
        'native',
        { providerId: 'ulid-anthropic', modelId: 'claude-x' },
        'Native Chat',
      );
    });

    it('leaves a Claude Code row unaffected: still shows the CC model/skip-permissions row, no NativeModelSelect', async () => {
      mockWindowClaude([ccRow()]);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} defaultSkipPermissions />);
      await expandRow('CC Chat');

      expect(await screen.findByText('Skip permissions')).toBeInTheDocument();
      // The picker is closed by default, so its search field is absent until opened.
      expect(screen.queryByPlaceholderText('Search all models…')).not.toBeInTheDocument();
      // CC Resume never gates on a native binding.
      const resumeBtn = screen.getByRole('button', { name: 'Resume session' });
      expect(resumeBtn).not.toBeDisabled();
    });

    // The preview panel's action card stays mounted between conversations, so each one must get ITS last
    // model, not only the first.
    it('pre-fills each previewed conversation with ITS last model, not only the first one', async () => {
      // Wide viewport, declared: the preview panel only exists there.
      (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
      Element.prototype.scrollIntoView = vi.fn();
      mockWindowClaude([
        nativeRow({ sessionId: 'a3f2aaaa-1111-4111-8111-000000000001', name: 'First Chat',
          lastUsedModel: { modelId: 'gpt-5', providerType: 'openrouter', providerLabel: 'OpenRouter' } }),
        nativeRow({ sessionId: 'a3f2aaaa-1111-4111-8111-000000000002', name: 'Second Chat',
          lastUsedModel: { modelId: 'claude-x', providerType: 'anthropic', providerLabel: 'Anthropic' } }),
      ]);
      (window as any).claude.chatsearch = {
        read: vi.fn(async (req: { id: string }) => previewPage(req.id, ['hello'])),
      };
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} />);

      fireEvent.click(await screen.findByText('First Chat'));
      await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent('GPT-5'));

      fireEvent.click(screen.getByText('Second Chat'));
      await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent('Claude X'));
      delete (window as any).matchMedia;
    });
  });
});

// The card's organize controls:
//   1. Complete is one click from the card.
//   2. Priority is picked like a tag but writes a FLAG and is not in the tag manager.
//   3. Resume pane and tag sheet are mutually exclusive.
//   4. A row that cannot resume here can still be organized (the sheet opens without expansion).
describe('organizing', () => {
  // The single-column layout again: on a wide desktop a click fills the preview panel instead.
  beforeAll(() => {
    (window as any).matchMedia = (q: string) => ({
      matches: q === '(max-width: 639.98px)',
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterAll(restoreViewport);

  const TAGS = [{ id: 'tag_a', label: 'Research', color: 'tag-blue', archived: false, createdAt: '' }];

  function row(overrides: Record<string, unknown> = {}) {
    return {
      sessionId: 'cc-1',
      name: 'CC Chat',
      projectSlug: 'proj',
      projectPath: '/tmp/proj',
      lastModified: Date.now(),
      size: 200,
      provider: 'claude',
      ...overrides,
    };
  }

  function mockWindowClaude(sessions: any[] = [row()]) {
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // these tests model the computer's own window
      session: {
        browse: vi.fn().mockResolvedValue(sessions),
        setFlag: vi.fn().mockResolvedValue({ ok: true }),
        setTag: vi.fn().mockResolvedValue({ ok: true }),
        setNote: vi.fn().mockResolvedValue({ ok: true }),
      },
      tags: {
        list: vi.fn().mockResolvedValue(TAGS),
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      },
      providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
      on: {},
    };
  }

  const mount = () => render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} />);

  describe('ResumeBrowser — organizing a conversation', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockWindowClaude();
    });

    it('opens rename from the full accessible name without expanding or resuming the card', async () => {
      (window as any).claude.sessionNaming = {
        title: vi.fn().mockResolvedValue({ title: 'CC Chat', manual: false }),
      };
      const onResume = vi.fn();
      const bubbled = vi.fn();
      render(<div onClick={bubbled}><ResumeBrowser open onClose={() => {}} onResume={onResume} /></div>);
      const name = await screen.findByText('CC Chat');
      const button = screen.getByRole('button', { name: 'Rename CC Chat' });
      expect(button).toContainElement(name);
      expect(button).toHaveAttribute('type', 'button');
      expect(button).toHaveAttribute('aria-haspopup', 'dialog');
      expect(button).toHaveClass('coarse-hit');
      button.focus();
      expect(button).toHaveFocus();
      fireEvent.click(name);
      expect(await screen.findByDisplayValue('CC Chat')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Resume session' })).not.toBeInTheDocument();
      expect(onResume).not.toHaveBeenCalled();
      expect(bubbled).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByDisplayValue('CC Chat')).not.toBeInTheDocument();
      expect(screen.getByText('CC Chat')).toBeInTheDocument();
    });

    it('opens rename on Enter without relying on a synthesized click', async () => {
      (window as any).claude.sessionNaming = {
        title: vi.fn().mockResolvedValue({ title: 'CC Chat', manual: false }),
      };
      mount();
      const name = await screen.findByRole('button', { name: 'Rename CC Chat' });
      fireEvent.keyDown(name, { key: 'Enter' });
      expect(await screen.findByDisplayValue('CC Chat')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Resume session' })).not.toBeInTheDocument();
    });

    // Both rename cues (dotted underline, pencil) are visible at rest: a phone has no hover.
    it('keeps both rename cues visible at rest, with no hover or focus reveal', async () => {
      (window as any).claude.sessionNaming = {};
      mount();
      const button = await screen.findByRole('button', { name: 'Rename CC Chat' });
      const name = screen.getByText('CC Chat');
      expect(button).toContainElement(name);
      expect(name).toHaveClass('underline', 'decoration-dotted', 'decoration-fg-muted');
      const pencil = button.querySelector('svg')!.parentElement!;
      for (const cue of [name, pencil]) {
        expect(cue.className).not.toMatch(/hover:|focus:|opacity-0|invisible|hidden|touch-reveal/);
      }
    });

    it('marks a session complete from the card, without opening the menu', async () => {
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Mark CC Chat complete' }));
      expect((window as any).claude.session.setFlag).toHaveBeenCalledWith('cc-1', 'complete', true);
    });

    it('says so when a change is refused, instead of silently undoing the tick', async () => {
      (window as any).claude.session.setFlag = vi.fn().mockResolvedValue({ ok: false, error: 'could not be saved' });
      const notices: string[] = [];
      const hear = (e: Event) => notices.push((e as CustomEvent).detail.message);
      window.addEventListener('youcoded:notice', hear);
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Mark CC Chat complete' }));
      await waitFor(() => expect(notices).toEqual(["Couldn't save this change."]));
      window.removeEventListener('youcoded:notice', hear);
    });

    // The row reverts to the old note, so the typed words must survive somewhere: the notice's Try again.
    it('keeps a refused note and saves it again from the notice', async () => {
      const setNote = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
      (window as any).claude.session.setNote = setNote;
      const notices: any[] = [];
      const hear = (e: Event) => notices.push((e as CustomEvent).detail);
      window.addEventListener('youcoded:notice', hear);
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Organize CC Chat' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add a note' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: 'call them back' } });
      fireEvent.blur(screen.getByRole('textbox', { name: 'Note' }));
      await waitFor(() => expect(notices.map((n) => n.message)).toEqual(["Couldn't save the note."]));
      expect(notices[0]).toMatchObject({ untilClosed: true, action: { label: 'Try again' } });
      act(() => notices[0].action.onClick());
      await waitFor(() => expect(setNote).toHaveBeenLastCalledWith('cc-1', 'call them back'));
      expect(await screen.findByText(/call them back/)).toBeInTheDocument();
      window.removeEventListener('youcoded:notice', hear);
    });

    it('offers to undo once complete', async () => {
      mockWindowClaude([row({ flags: { complete: true } })]);
      mount();
      // Complete rows are filtered out by default — turn Show complete on so the
      // row is listed, then assert the icon has flipped to its undo affordance.
      fireEvent.click(await screen.findByRole('switch', { name: 'Show complete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Mark CC Chat not complete' }));
      expect((window as any).claude.session.setFlag).toHaveBeenCalledWith('cc-1', 'complete', false);
    });

    // Priority is now the Pin to top switch (pick-menus-2#PM2-3) — the same stored flag.
    it('pins through the Pin to top switch, writing the priority flag, not a tag', async () => {
      mount();
      fireEvent.click(await screen.findByRole('button', { name: /Organize CC Chat/ }));
      fireEvent.click(await screen.findByRole('switch', { name: 'Pin to top' }));
      expect((window as any).claude.session.setFlag).toHaveBeenCalledWith('cc-1', 'priority', true);
      expect((window as any).claude.session.setTag).not.toHaveBeenCalled();
    });

    it('offers no Priority tag — pinning is not a tag any more', async () => {
      mount();
      fireEvent.click(await screen.findByRole('button', { name: /Organize CC Chat/ }));
      // The registry tag is offered (and editable on click); there is no Priority pill.
      expect(await screen.findByRole('button', { name: 'Edit Research' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Priority/ })).not.toBeInTheDocument();
    });

    // The tag icon opens Session details as a popup named for the conversation.
    it('opens Session details as a popup named for the conversation, and closes it again', async () => {
      mount();
      fireEvent.click(await screen.findByRole('button', { name: /Organize CC Chat/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Session details' });
      expect(within(dialog).getByRole('button', { name: 'Rename CC Chat' })).toBeInTheDocument();
      expect(within(dialog).getByPlaceholderText('Search or create a tag…')).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Close Session details' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Session details' })).toBeNull());
    });

    it('organizes a row that cannot be resumed on this device', async () => {
      mockWindowClaude([row({ sessionId: 'cc-2', name: 'Synced Elsewhere', missingProject: true })]);
      mount();
      fireEvent.click(await screen.findByRole('button', { name: /Organize Synced Elsewhere/ }));
      expect(await screen.findByPlaceholderText('Search or create a tag…')).toBeInTheDocument();
    });
  });
});

// The wide two-pane layout, where a click fills the preview panel. The sections above cover only the
// single-column one.
describe('preview panel', () => {
  // Wide: jsdom has no matchMedia, and the hook already treats its absence as
  // wide — stubbed anyway so the intent is on the page rather than inherited
  // from a gap in the environment.
  const setViewport = (narrow: boolean) => {
    (window as any).matchMedia = (q: string) => ({
      matches: narrow && q === '(max-width: 639.98px)',
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  };

  beforeAll(() => {
    // jsdom implements neither; the chat components the preview renders may
    // call scrollIntoView, and the sheet measures itself with ResizeObserver.
    Element.prototype.scrollIntoView = vi.fn();
    if (typeof window.ResizeObserver === 'undefined') {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
  });
  afterEach(() => { cleanup(); delete (window as any).__PLATFORM__; });
  afterAll(restoreViewport);

  const row = (o: Record<string, unknown> = {}) => ({
    sessionId: 'a3f2aaaa-1111-4111-8111-111111111111',
    name: 'Permission ask timeout',
    projectSlug: 'proj',
    projectPath: '/tmp/youcoded',
    lastModified: Date.now(),
    size: 200,
    provider: 'claude',
    ...o,
  });

  function mockClaude(sessions: any[]) {
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // these tests model the computer's own window
      session: {
        browse: vi.fn().mockResolvedValue(sessions),
        setFlag: vi.fn().mockResolvedValue({ ok: true }),
        setTag: vi.fn().mockResolvedValue({ ok: true }),
        setNote: vi.fn().mockResolvedValue({ ok: true }),
        getMeta: vi.fn().mockResolvedValue({ tags: [], note: '' }),
      },
      tags: { list: vi.fn().mockResolvedValue([]) },
      providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
      chatsearch: {
        read: vi.fn(async (req: { id: string }) => previewPage(req.id, ['why did the ask time out'])),
      },
      on: {},
    };
  }

  const open = () => render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} defaultModel="sonnet" />);

  describe('Resume browser — the preview panel', () => {
    it('keeps the previewed chat on its own model after closing and reopening', async () => {
      setViewport(false);
      mockClaude([row({ lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' } })]);
      const onResume = vi.fn().mockResolvedValue(true);
      const view = (isOpen: boolean) => <ResumeBrowser open={isOpen} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />;
      const { rerender } = render(view(true));
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await screen.findByText(/why did the ask time out/);
      await act(async () => { rerender(view(false)); });
      await act(async () => { rerender(view(true)); });
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Resume session' })); });
      expect(onResume.mock.calls[0][3]).toBe('opus[1m]');
    });

    it('fills the panel with the conversation instead of expanding the card', async () => {
      setViewport(false);
      mockClaude([row()]);
      open();
      // Nothing is previewed until a row is clicked (R2: "blank" — the panel
      // never opens the most recent conversation by itself).
      expect(screen.queryByText(/why did the ask time out/)).not.toBeInTheDocument();
      expect((window as any).claude.chatsearch.read).not.toHaveBeenCalled();

      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await waitFor(() => expect(screen.getByText(/why did the ask time out/)).toBeInTheDocument());
      // The card in the LIST does not grow its own resume controls any more —
      // they live in the card at the foot of the panel, which is the only
      // Resume session button on screen.
      expect(screen.getAllByRole('button', { name: 'Resume session' })).toHaveLength(1);
    });

    it('an Antigravity row previews in its own lane, labelled Antigravity (never Claude Code), and resumes on its own agent', async () => {
      setViewport(false);
      mockClaude([row({ provider: 'antigravity', name: 'Agy chat', sessionId: 'agy-0001' })]);
      const onResume = vi.fn().mockResolvedValue(true);
      render(<ResumeBrowser open={true} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />);
      fireEvent.click(await screen.findByText('Agy chat'));
      await waitFor(() => expect(screen.getByText(COPY.paneSubtitle('antigravity'))).toBeInTheDocument());
      expect(screen.getByText('Antigravity · read-only')).toBeInTheDocument();
      expect(screen.queryByText(/Claude Code · read-only/)).toBeNull();
      expect((window as any).claude.chatsearch.read).toHaveBeenCalledWith(expect.objectContaining({ provider: 'antigravity', id: 'agy-0001' }));
      // No Claude model control is drawn for it (its model is Antigravity's own), and Resume names the provider so App takes the Antigravity arm.
      expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Resume session' }));
      await waitFor(() => expect(onResume).toHaveBeenCalled());
      expect(onResume.mock.calls[0][6]).toBe('antigravity');
    });

    // The arrival is keyed on the transcript having SETTLED, not on the click:
    // reading one off disk takes real time, and keyed on the click the spring
    // played out over a loading line while the bubbles landed after it.
    it('waits for the transcript before it animates the sheet in', async () => {
      setViewport(false);
      mockClaude([row()]);
      let release: (v: unknown) => void = () => {};
      (window as any).claude.chatsearch.read = vi.fn((req: { id: string }) => new Promise((r) => {
        release = () => r(previewPage(req.id, ['why did the ask time out']));
      }));
      const { container } = open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      // Still reading: nothing is wearing the arrival yet.
      await waitFor(() => expect((window as any).claude.chatsearch.read).toHaveBeenCalled());
      expect(container.querySelector('.switch-arrival')).toBeNull();

      release(null);
      await waitFor(() => expect(container.querySelector('.switch-arrival')).not.toBeNull());
      // …and the bubbles are already there when it starts, which is the point.
      expect(container.querySelector('.switch-arrival')!.textContent).toContain('why did the ask time out');
    });

    // Scrolling up through a preview slides the top card away; scrolling down brings it back. jsdom lays out
    // nothing, so position and height are driven by hand.
    const pickAndGrabScroller = async () => {
      const { container } = open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await waitFor(() => expect(container.querySelector('.preview-header-slide')).not.toBeNull());
      const strip = container.querySelector('.preview-header-slide')!;
      // Solid behind the card, so no half line of a message shows above or beside it.
      expect(strip).toHaveClass('preview-backdrop');
      const scroller = container.querySelector('[data-preview-id] .overflow-y-auto') as HTMLElement;
      const pos = { top: 1000, height: 3000 };
      Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => pos.top });
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => pos.height });
      const scrollTo = (top: number, height = pos.height) => { pos.top = top; pos.height = height; fireEvent.scroll(scroller); };
      scrollTo(1000); // the first scroll only takes a bearing
      return { strip, scrollTo };
    };

    it('tucks the header card away while you scroll up, and brings it back as you scroll down', async () => {
      setViewport(false);
      mockClaude([row()]);
      const { strip, scrollTo } = await pickAndGrabScroller();
      expect(strip).not.toHaveAttribute('data-tucked');
      scrollTo(900);
      expect(strip).toHaveAttribute('data-tucked');
      scrollTo(903); // a nudge under the threshold moves nothing
      expect(strip).toHaveAttribute('data-tucked');
      scrollTo(1000);
      expect(strip).not.toHaveAttribute('data-tucked');
    });

    it('keeps the card tucked when Load older pushes the conversation down without anyone scrolling', async () => {
      setViewport(false);
      mockClaude([row()]);
      const { strip, scrollTo } = await pickAndGrabScroller();
      scrollTo(0);
      expect(strip).toHaveAttribute('data-tucked');
      // Older messages land above: taller content, position pushed down to match.
      scrollTo(2000, 5000);
      expect(strip).toHaveAttribute('data-tucked');
    });

    it('brings a tucked card back when keyboard focus lands on it', async () => {
      setViewport(false);
      mockClaude([row()]);
      const { strip, scrollTo } = await pickAndGrabScroller();
      scrollTo(0);
      expect(strip).toHaveAttribute('data-tucked');
      act(() => { (strip.querySelector('button') as HTMLButtonElement).focus(); });
      expect(strip).not.toHaveAttribute('data-tucked');
    });

    // A conversation too short to scroll cannot slide the card away, so room is reserved under it. Heights
    // are driven by hand; reserved room counts toward scroll height like real padding.
    describe('room under the card for a conversation too short to scroll', () => {
      const layout = { natural: 300, client: 600, card: 64 };
      const isScroller = (el: Element) => el.matches('[data-preview-id] .overflow-y-auto');
      const proto = HTMLElement.prototype as any;
      const saved: Record<string, PropertyDescriptor | undefined> = {};
      let roCallbacks: ResizeObserverCallback[] = [];
      // What each live observer watches, so a test can say which layer is observed.
      let roLive: Array<{ observed: Element[]; live: boolean }> = [];
      let savedRO: typeof ResizeObserver;
      beforeEach(() => {
        layout.natural = 300; layout.client = 600; layout.card = 64;
        for (const k of ['offsetHeight', 'clientHeight', 'scrollHeight']) saved[k] = Object.getOwnPropertyDescriptor(proto, k);
        Object.defineProperty(proto, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('preview-header-slide') ? layout.card : 0; } });
        Object.defineProperty(proto, 'clientHeight', { configurable: true, get(this: HTMLElement) { return isScroller(this) ? layout.client : 0; } });
        Object.defineProperty(proto, 'scrollHeight', { configurable: true, get(this: HTMLElement) {
          if (!isScroller(this)) return 0;
          return Math.max(layout.client, layout.natural + (this.style.paddingTop ? layout.card : 0));
        } });
        // A recording observer, so a test can say "the content changed size".
        roCallbacks = []; roLive = [];
        savedRO = window.ResizeObserver;
        window.ResizeObserver = class {
          private rec = { observed: [] as Element[], live: true };
          constructor(cb: ResizeObserverCallback) { roCallbacks.push(cb); roLive.push(this.rec); }
          observe(el: Element) { this.rec.observed.push(el); } unobserve() {} disconnect() { this.rec.live = false; }
        } as unknown as typeof ResizeObserver;
      });
      afterEach(() => {
        for (const [k, d] of Object.entries(saved)) {
          if (d) Object.defineProperty(proto, k, d); else delete proto[k];
        }
        window.ResizeObserver = savedRO;
      });
      const pick = async () => {
        const { container } = open();
        fireEvent.click(await screen.findByText('Permission ask timeout'));
        await waitFor(() => expect(screen.getByText(/why did the ask time out/)).toBeInTheDocument());
        await waitFor(() => expect(container.querySelector('.preview-header-slide')).not.toBeNull());
        const strip = container.querySelector('.preview-header-slide')!;
        const scroller = container.querySelector(`[data-preview-id="${row().sessionId}"] .overflow-y-auto`) as HTMLElement;
        return { strip, scroller };
      };

      it('reserves the card\'s measured height above a short conversation and holds the card in place', async () => {
        setViewport(false);
        mockClaude([row()]);
        const { strip, scroller } = await pick();
        // The card's measured 64px on top of the pane's own 0.75rem (the
        // browser may write the two terms in either order).
        await waitFor(() => expect(scroller.style.paddingTop).toMatch(/^calc\((0\.75rem \+ 64px|64px \+ 0\.75rem)\)$/));
        expect(scroller).toHaveAttribute('data-top-reserved');
        // Scrolling cannot slide the card away from the room kept for it.
        // (A 50px move up is well past the tuck threshold.)
        let top = 50;
        Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: () => {} });
        fireEvent.scroll(scroller);
        top = 0;
        fireEvent.scroll(scroller);
        expect(strip).not.toHaveAttribute('data-tucked');
      });

      it('reserves nothing for a conversation long enough to scroll', async () => {
        setViewport(false);
        mockClaude([row()]);
        layout.natural = 3000;
        const { scroller } = await pick();
        // settle: the layout effects have run once the conversation is drawn.
        expect(scroller.style.paddingTop).toBe('');
        expect(scroller).not.toHaveAttribute('data-top-reserved');
      });

      it('releases the room when the content grows past the visible height, and takes it again when it fits', async () => {
        setViewport(false);
        mockClaude([row()]);
        const { scroller } = await pick();
        await waitFor(() => expect(scroller).toHaveAttribute('data-top-reserved'));
        // Exactly the visible height still fits (cannot scroll).
        layout.natural = 600;
        act(() => { for (const cb of roCallbacks) cb([], {} as ResizeObserver); });
        expect(scroller).toHaveAttribute('data-top-reserved');
        layout.natural = 601;
        act(() => { for (const cb of roCallbacks) cb([], {} as ResizeObserver); });
        expect(scroller.style.paddingTop).toBe('');
        expect(scroller).not.toHaveAttribute('data-top-reserved');
        // A taller window: it fits again.
        layout.client = 900;
        act(() => { for (const cb of roCallbacks) cb([], {} as ResizeObserver); });
        expect(scroller).toHaveAttribute('data-top-reserved');
      });

      it('a conversation kept loaded behind the one on screen is not observed for resizes', async () => {
        setViewport(false);
        const other = row({ sessionId: 'b4e3bbbb-2222-4222-8222-222222222222', name: 'Other chat' });
        mockClaude([row(), other]);
        const { scroller } = await pick();
        const watched = (el: Element) => roLive.some((o) => o.live && o.observed.includes(el));
        await waitFor(() => expect(watched(scroller)).toBe(true));
        fireEvent.click(await screen.findByText('Other chat'));
        await waitFor(() => expect(document.querySelector(`[data-preview-id="${other.sessionId}"] .overflow-y-auto`)).not.toBeNull());
        const shown = document.querySelector(`[data-preview-id="${other.sessionId}"] .overflow-y-auto`)!;
        await waitFor(() => expect(watched(shown)).toBe(true));
        // The first conversation is still built (hidden), but nothing watches it.
        expect(scroller.isConnected).toBe(true);
        expect(watched(scroller)).toBe(false);
      });
    });

    it('reads the conversation ONCE per row, not on every keystroke in the search box', async () => {
      setViewport(false);
      mockClaude([row()]);
      open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await waitFor(() => expect((window as any).claude.chatsearch.read).toHaveBeenCalledTimes(1));

      const search = screen.getByPlaceholderText('Search sessions...');
      fireEvent.change(search, { target: { value: 'p' } });
      fireEvent.change(search, { target: { value: 'pe' } });
      fireEvent.change(search, { target: { value: 'per' } });
      expect((window as any).claude.chatsearch.read).toHaveBeenCalledTimes(1);
    });

    it('stays single-column on a narrow viewport', async () => {
      setViewport(true);
      mockClaude([row()]);
      open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Resume session' })).toBeInTheDocument());
      expect((window as any).claude.chatsearch.read).not.toHaveBeenCalled();
    });

    // Resume needs the project folder; reading does not. A conversation synced in
    // from another device is exactly what a preview is for, so it previews — and
    // says why there is no Resume button instead of offering a broken one.
    it('previews a conversation whose project folder is not on this device', async () => {
      setViewport(false);
      mockClaude([row({ missingProject: true, projectPath: '', projectSlug: '' })]);
      open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await waitFor(() => expect(screen.getByText(/why did the ask time out/)).toBeInTheDocument());
      expect(screen.getByText(/has to be resumed where its folder lives/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Resume session' })).not.toBeInTheDocument();
    });

    // The transcript itself has not arrived, so there is nothing to show.
    it('leaves a not-yet-synced conversation inert', async () => {
      setViewport(false);
      mockClaude([row({ notSyncedYet: true })]);
      open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      expect((window as any).claude.chatsearch.read).not.toHaveBeenCalled();
    });

    // chatsearch:read answers not-implemented-on-mobile (SessionService.kt), so
    // the panel could only ever show an error there. A tablet is wide enough to
    // pass the width test, which is the case this covers.
    it('stays single-column on Android even when the viewport is wide', async () => {
      setViewport(false);
      (window as any).__PLATFORM__ = 'android';
      mockClaude([row()]);
      open();
      fireEvent.click(await screen.findByText('Permission ask timeout'));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Resume session' })).toBeInTheDocument());
      expect((window as any).claude.chatsearch.read).not.toHaveBeenCalled();
    });
  });
});

// A slow first load says it is still loading and offers a retry, not just a spinner.
describe('ResumeBrowser — a slow load says so', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('shows nothing extra at first, "still loading" + Try again after 6 s, and Try again asks again', async () => {
    vi.useFakeTimers();
    const browse = vi.fn(() => new Promise(() => {}));        // never answers
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // these tests model the computer's own window
      session: { browse, setFlag: vi.fn(), setTag: vi.fn(), setNote: vi.fn() },
      tags: { list: vi.fn().mockResolvedValue([]) },
      providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
      on: {},
    };
    render(<ResumeBrowser open={true} onClose={() => {}} onResume={() => {}} defaultModel="sonnet" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(5900); });
    expect(screen.queryByText(/Still loading/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText('Still loading — this is taking longer than usual.')).toBeInTheDocument();

    const callsBefore = browse.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(browse.mock.calls.length).toBe(callsBefore + 1);
    // The wait starts over: the line goes away until another 6 s pass.
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.queryByText(/Still loading/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(screen.getByText(/Still loading/)).toBeInTheDocument();
  });
});

// The list from the last visit is shown at once; the newer one replaces it when it arrives.
describe('reopening Resume', () => {
  // Single column, so a card expands its own Resume button.
  beforeAll(() => {
    (window as any).matchMedia = (q: string) => ({ matches: q === '(max-width: 639.98px)', media: q, addEventListener: () => {}, removeEventListener: () => {} });
  });
  afterAll(restoreViewport);

  const row = (id: string, name: string) => ({ sessionId: id, name, projectSlug: 'p', projectPath: '/tmp/p', lastModified: Date.now(), size: 200, provider: 'claude' });

  /** Opens once with two rows, closes, and reopens with the second read still unanswered. */
  async function reopen() {
    let answer!: (rows: unknown[]) => void;
    const browse = vi.fn()
      .mockResolvedValueOnce([row('a', 'Alpha'), row('b', 'Beta')])
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    let metaChanged!: (sid: string, meta: unknown) => void;
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      session: { browse, setFlag: vi.fn() },
      tags: { list: vi.fn().mockResolvedValue([]) },
      providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
      on: { sessionMetaChanged: (cb: typeof metaChanged) => { metaChanged = cb; return () => {}; } },
    };
    const onResume = vi.fn().mockResolvedValue(true);
    const view = (open: boolean) => <ResumeBrowser open={open} onClose={() => {}} onResume={onResume} />;
    const { rerender } = render(view(true));
    await screen.findByText('Alpha');
    rerender(view(false));
    rerender(view(true));
    return { onResume, answer: (rows: unknown[]) => act(async () => { answer(rows); }), metaChanged: (sid: string, meta: unknown) => act(async () => metaChanged(sid, meta)) };
  }

  const pressResume = async (name: string) => {
    fireEvent.click(screen.getByText(name));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume session' })); });
  };

  it('shows the last list with no spinner while the new one loads', async () => {
    await reopen();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.queryByText(/loading/i)).not.toBeInTheDocument();
  });

  it('resumes at once from the shown list, without waiting for the new one', async () => {
    const { onResume } = await reopen();
    await pressResume('Alpha');
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('drops the kept list when the screen connects to a different computer', async () => {
    const { answer } = await reopen();
    (window as any).claude.session.browse = vi.fn(async () => [row('z', 'Zed')]);
    await act(async () => { setConnectionMode('remote'); });
    // The read begun before the switch answers last and is ignored.
    await answer([row('a', 'Alpha')]);
    expect(screen.getByText('Zed')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    await act(async () => { setConnectionMode('local'); });
  });

  it('moves an open card to the model the new list names', async () => {
    const { onResume, answer } = await reopen();
    fireEvent.click(screen.getByText('Alpha'));
    await answer([{ ...row('a', 'Alpha'), lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' } }]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume session' })); });
    expect(onResume.mock.calls[0][3]).toBe('opus[1m]');
  });

  it('keeps a change that arrived while the new list was loading', async () => {
    const { answer, metaChanged } = await reopen();
    await metaChanged('b', { flag: 'complete', value: true });
    await answer([row('a', 'Alpha'), row('b', 'Beta')]);
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
  });
});

describe('keyboard focus when Resume closes', () => {
  it('goes back to what opened it', async () => {
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      session: { browse: vi.fn(async () => []) },
      tags: { list: async () => [] }, on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
      providers: { list: async () => [], catalog: async () => [] }, models: { onDownloadProgress: () => () => {} },
    };
    const view = (open: boolean) => <><button>Opener</button><ResumeBrowser open={open} onClose={() => {}} onResume={() => {}} defaultModel="sonnet" defaultSkipPermissions={false} /></>;
    const r = render(view(false));
    const opener = screen.getByRole('button', { name: 'Opener' });
    opener.focus(); fireEvent.keyDown(opener, { key: 'Enter' });
    r.rerender(view(true));
    await waitFor(() => expect(document.activeElement).not.toBe(opener));
    await act(async () => { r.rerender(view(false)); });
    expect(document.activeElement).toBe(opener);
  });
});
