// @vitest-environment jsdom
// Finding and reopening a past chat, as a person does it: the real Resume browser through one
// `mount` helper and a full fake `window.claude`. Controls are found by role and loose patterns;
// wording is never pinned.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Counts card renders: every list card with a recorded model resolves its brand once per
// render, keyed by a model id unique to that card.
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
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { previewPage } from './helpers/preview-page';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { isPlaceholderModelId } from '../src/shared/model-ids';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { COPY } from '../src/shared/chatsearch-refs';
import { setConnectionMode } from '../src/renderer/platform';

beforeAll(() => {
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView = vi.fn(); // jsdom has none; the browser scrolls rows into view
});
// WHY: jsdom has no matchMedia (the viewport hook reads that as "wide"), so each scenario
// declares its viewport through `mount` and the stub is removed again afterwards.
afterEach(() => { cleanup(); brandCalls.clear(); delete (window as any).matchMedia; delete (window as any).__PLATFORM__; });

const PROVIDERS = [
{ id: 'ulid-openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true }, { id: 'ulid-anthropic', type: 'anthropic', label: 'Anthropic', enabled: true, builtIn: false, hasKey: true, ready: true },
];
const CATALOG = [
{ id: 'gpt-5', providerId: 'ulid-openrouter', label: 'GPT-5' }, { id: 'anthropic/claude-sonnet-4.5', providerId: 'ulid-openrouter', label: 'Claude Sonnet 4.5' }, { id: 'claude-x', providerId: 'ulid-anthropic', label: 'Claude X' },
];
const TAGS = [
{ id: 'tag_a', label: 'Research', color: 'tag-blue', archived: false, createdAt: '' }, { id: 'tag_b', label: 'Work', color: 'tag-green', archived: false, createdAt: '' },
];

type Bridge = { providers?: any[]; catalog?: any[]; tags?: any[]; chatsearch?: object; extra?: Record<string, unknown> };
function installBridge(sessions: any[], o: Bridge = {}) {
  const resolved = (v: unknown) => vi.fn().mockResolvedValue(v);
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    session: {
      browse: resolved(sessions), setFlag: resolved({ ok: true }), setTag: resolved({ ok: true }), setNote: resolved({ ok: true }),
      getMeta: resolved({ tags: [], note: '' }),
    },
    tags: { list: resolved(o.tags ?? []), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    providers: { catalog: resolved(o.catalog ?? CATALOG), list: resolved(o.providers ?? PROVIDERS) },
    ...(o.chatsearch ? { chatsearch: o.chatsearch } : {}),
    on: {},
    ...(o.extra ?? {}),
  };
  return (window as any).claude;
}

// A Claude Code chat row; native rows and flags are passed in as overrides.
const chat = (o: Record<string, unknown> = {}) => ({
  sessionId: 'cc-1', name: 'CC Chat', projectSlug: 'proj', projectPath: '/tmp/proj', lastModified: Date.now(), size: 200, provider: 'claude', ...o,
});
const native = (o: Record<string, unknown> = {}) => chat({ sessionId: 'native-1', name: 'Native Chat', provider: 'native', harnessId: 'assistant', ...o });
const ran = (modelId: string, providerType = 'claude-code') => ({ lastUsedModel: { modelId, providerType, providerLabel: providerType } });

/** The one mount: pick the viewport, install the bridge, render the real browser. */
function mount(sessions: any[], o: { narrow?: boolean; bridge?: Bridge; props?: Record<string, unknown> } = {}) {
  (window as any).matchMedia = (q: string) => ({
    matches: !!o.narrow && q === '(max-width: 639.98px)', media: q, addEventListener: () => {}, removeEventListener: () => {},
  });
  const claude = installBridge(sessions, o.bridge);
  const onResume = vi.fn();
  const onClose = vi.fn();
  const view = render(
    <EscCloseProvider><ResumeBrowser open onClose={onClose} onResume={onResume} defaultModel="sonnet" {...o.props} /></EscCloseProvider>,
  );
  return { ...view, claude, onResume, onClose };
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name });
const pick = async (name: string) => fireEvent.click(await screen.findByText(name)); // select a row by its title
const resumeSession = () => screen.findByRole('button', { name: /resume session/i });
/** The model a Resume press forwards for Claude Code (4th argument). */
const forwardedAlias = (onResume: ReturnType<typeof vi.fn>, call = 0) => onResume.mock.calls[call][3];
const modelPicker = () => screen.findByRole('button', { name: /^Model:/ });

describe('reopening a chat from the single-column list', () => {
  it('opens each Claude Code chat on the model it last ran on, and falls back to the default when it cannot tell', async () => {
    // [recorded model id, alias Resume should forward (null = unknown, so the app-wide default)]
    const cases: [string, string | null][] = [
      ['claude-opus-5', 'opus[1m]'], ['claude-opus-4-5-20251101', 'opus[1m]'], ['claude-sonnet-4-6', 'sonnet'],
      ['claude-haiku-4-5-20251001', 'haiku'], ['claude-fable-5', 'fable'], ['sonnet', 'sonnet'], ['OPUS', 'opus[1m]'],
      ['<synthetic>', null], ['  <synthetic>  ', null], ['gpt-5.6-sol', null], ['', null],
    ];
    const rows = [
      ...cases.map(([id], i) => chat({ sessionId: `cc-${i}`, name: `Chat ${i}`, ...ran(id) })),
      chat({ sessionId: 'cc-none', name: 'No Model Chat' }), // records no model at all
    ];
    const { onResume } = mount(rows, { narrow: true, props: { defaultModel: 'default-x' } });
    const expected = [...cases.map(([, a]) => a ?? 'default-x'), 'default-x'];
    for (let i = 0; i < rows.length; i++) {
      // WHY one chat after another in the same list: the prefill is one piece of state shared by
      // every card, so a stale value from the previous row would show up as a wrong alias here.
      await pick(rows[i].name);
      if (i === 0) expect(await modelPicker()).toHaveTextContent(/Opus/); // visible without opening the menu
      fireEvent.click(await resumeSession());
      await waitFor(() => expect(onResume).toHaveBeenCalledTimes(i + 1));
      expect(forwardedAlias(onResume, i), rows[i].name).toBe(expected[i]);
    }
  });

  it('Claude Code placeholder model ids (the ones it stamps on its own error lines) are never mistaken for a model', () => {
    for (const id of ['<synthetic>', '  <synthetic>  ', '<>']) expect(isPlaceholderModelId(id), id).toBe(true);
    for (const id of ['claude-opus-5', '', 'claude-opus-5<beta']) expect(isPlaceholderModelId(id), id).toBe(false);
  });

  it('a model picked by hand wins over the one the chat last ran on', async () => {
    const { onResume } = mount([chat(ran('claude-opus-5'))], { narrow: true });
    await pick('CC Chat');
    fireEvent.click(await modelPicker());
    fireEvent.change(await screen.findByPlaceholderText(/search all models/i), { target: { value: 'Fable' } });
    fireEvent.click(await screen.findByText(/Fable/));
    fireEvent.click(await resumeSession());
    expect(forwardedAlias(onResume)).toBe('fable');
  });

  it('a chat from the built-in assistant needs a model that exists on this device; one from Claude Code never does', async () => {
    const rows = [
      // Its model id merely CONTAINS a Claude family word: that must not become a Claude Code alias.
      native({ sessionId: 'n-hit', name: 'Known Model Chat', ...ran('anthropic/claude-sonnet-4.5', 'openrouter') }),
      native({ sessionId: 'n-miss', name: 'Lost Model Chat', ...ran('gpt-4-nonexistent', 'openrouter') }),
      chat({ sessionId: 'cc-2', name: 'CC Chat' }),
    ];
    // `defaultSkipPermissions` is the Settings unlock that shows the Skip permissions switch.
    const { onResume } = mount(rows, { narrow: true, props: { defaultModel: 'haiku', defaultSkipPermissions: true } });
    // The model is found on this device: Resume is ready with no click, and sends that binding.
    await pick('Known Model Chat');
    const go = await resumeSession();
    await waitFor(() => expect(go).not.toBeDisabled());
    fireEvent.click(go);
    expect(forwardedAlias(onResume)).toBe('haiku');
    expect(onResume.mock.calls[0][7]).toEqual({ providerId: 'ulid-openrouter', modelId: 'anthropic/claude-sonnet-4.5' });
    // The model is not offered here: nothing is guessed, Resume stays off until one is chosen.
    await pick('Lost Model Chat');
    await waitFor(() => expect(screen.getByRole('button', { name: /resume session/i })).toBeDisabled());
    expect(screen.queryByText('Skip permissions')).not.toBeInTheDocument(); // Claude Code-only control
    fireEvent.click(await modelPicker());
    const search = await screen.findByPlaceholderText(/search all models/i);
    fireEvent.change(search, { target: { value: 'GPT' } });
    expect(await screen.findByText(/GPT-5/)).toBeInTheDocument(); // the whole catalogue is searchable
    fireEvent.change(search, { target: { value: 'Claude X' } });
    fireEvent.click(await screen.findByText(/Claude X/));
    await waitFor(() => expect(screen.getByRole('button', { name: /resume session/i })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /resume session/i }));
    expect(onResume.mock.calls[1].slice(0, 3)).toEqual(['n-miss', 'proj', '/tmp/proj']);
    expect(onResume.mock.calls[1][7]).toEqual({ providerId: 'ulid-anthropic', modelId: 'claude-x' });
    // A Claude Code chat: skip-permissions shows, there is no native picker, Resume is never gated.
    await pick('CC Chat');
    expect(await screen.findByText('Skip permissions')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/search all models/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /resume session/i })).not.toBeDisabled();
  });
});

describe('organizing a chat from its card', () => {
  const rows = () => [chat(), chat({ sessionId: 'cc-2', name: 'Synced Elsewhere', missingProject: true }), chat({ sessionId: 'cc-3', name: 'Done Chat', flags: { complete: true } })];
  const organize = async (name: RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

  it('renaming opens from the name (click or Enter) without opening or resuming the chat', async () => {
    const naming = { title: vi.fn().mockResolvedValue({ title: 'CC Chat', manual: false }) };
    const { onResume } = mount(rows(), { narrow: true, bridge: { extra: { sessionNaming: naming } } });
    const name = await screen.findByText('CC Chat');
    expect(screen.getByRole('button', { name: /rename cc chat/i })).toContainElement(name);
    fireEvent.click(name);
    expect(await screen.findByDisplayValue('CC Chat')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /resume session/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(screen.queryByDisplayValue('CC Chat')).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('button', { name: /rename cc chat/i }), { key: 'Enter' });
    expect(await screen.findByDisplayValue('CC Chat')).toBeInTheDocument();
    expect(onResume).not.toHaveBeenCalled(); // renaming never opened the chat
  });

  it('completing, undoing, pinning and tagging each save the right thing', async () => {
    const { claude } = mount(rows(), { narrow: true, bridge: { tags: TAGS.slice(0, 1) } });
    // Complete is one click from the card; the finished chat only shows once "Show complete" is on.
    expect(screen.queryByText('Done Chat')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /mark cc chat complete/i }));
    expect(claude.session.setFlag).toHaveBeenCalledWith('cc-1', 'complete', true);
    fireEvent.click(await screen.findByRole('switch', { name: /show complete/i }));
    fireEvent.click(await screen.findByRole('button', { name: /mark done chat not complete/i }));
    expect(claude.session.setFlag).toHaveBeenCalledWith('cc-3', 'complete', false);
    // Pinning is a stored flag, not a tag; the tag list offers real tags only.
    await organize(/organize cc chat/i);
    expect(await screen.findByRole('button', { name: /edit research/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /priority/i })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('switch', { name: /pin to top/i }));
    expect(claude.session.setFlag).toHaveBeenCalledWith('cc-1', 'priority', true);
    expect(claude.session.setTag).not.toHaveBeenCalled();
  });

  it('says so when a change is refused, instead of silently undoing the tick', async () => {
    const notices: string[] = [];
    const hear = (e: Event) => notices.push((e as CustomEvent).detail.message);
    window.addEventListener('youcoded:notice', hear);
    try {
      mount(rows(), { narrow: true, bridge: { extra: { session: { browse: vi.fn().mockResolvedValue(rows()), setFlag: vi.fn().mockResolvedValue({ ok: false, error: 'could not be saved' }) } } } });
      fireEvent.click(await screen.findByRole('button', { name: /mark cc chat complete/i }));
      await waitFor(() => expect(notices).toHaveLength(1));
      expect(notices[0]).toMatch(/couldn.t save this change/i);
    } finally { window.removeEventListener('youcoded:notice', hear); }
  });

  // The row reverts to the old note, so the typed words must survive somewhere: the notice's Try again.
  it('keeps a refused note and saves it again from the notice', async () => {
    const notices: any[] = [];
    const hear = (e: Event) => notices.push((e as CustomEvent).detail);
    window.addEventListener('youcoded:notice', hear);
    try {
      const { claude } = mount(rows(), { narrow: true });
      claude.session.setNote = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
      await organize(/organize cc chat/i);
      fireEvent.click(await screen.findByRole('button', { name: /add a note/i }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: 'call them back' } });
      fireEvent.blur(screen.getByRole('textbox', { name: 'Note' }));
      await waitFor(() => expect(notices).toHaveLength(1));
      expect(notices[0].message).toMatch(/couldn.t save the note/i);
      expect(notices[0]).toMatchObject({ untilClosed: true, action: { label: 'Try again' } });
      act(() => notices[0].action.onClick());
      await waitFor(() => expect(claude.session.setNote).toHaveBeenLastCalledWith('cc-1', 'call them back'));
      expect(await screen.findByText(/call them back/)).toBeInTheDocument();
    } finally { window.removeEventListener('youcoded:notice', hear); }
  });

  it('details open as a popup over the list, can be closed, and work for a chat that cannot be resumed here', async () => {
    mount(rows(), { narrow: true });
    await organize(/organize cc chat/i);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /rename cc chat/i })).toBeInTheDocument();
    expect(within(dialog).getByPlaceholderText(/tag/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await organize(/organize synced elsewhere/i); // inert rows never expand, yet can still be tagged
    expect(await screen.findByPlaceholderText(/tag/i)).toBeInTheDocument();
  });
});

describe('filtering the list', () => {
  const rows = [
    chat({ sessionId: 's1', name: 'Alpha', projectSlug: 'one', projectPath: '/tmp/one', lastModified: 3, tags: ['tag_a'] }),
    chat({ sessionId: 's2', name: 'Beta', projectSlug: 'two', projectPath: '/tmp/two', lastModified: 2, tags: ['tag_b'] }),
    chat({ sessionId: 's3', name: 'Gamma', projectSlug: 'one', projectPath: '/tmp/one', lastModified: 1, tags: [] }),
  ];
  const chip = (name: RegExp | string, root: HTMLElement | Document = document) =>
    [...root.querySelectorAll('button')].find((b) => (typeof name === 'string' ? b.textContent?.trim().startsWith(name) : name.test(b.textContent ?? ''))) as HTMLButtonElement;

  it('on a phone the filters live in a panel behind the search box, and picking from it keeps the panel open', async () => {
    const { onClose } = mount(rows, { narrow: true, bridge: { tags: TAGS } });
    await screen.findByText('Alpha');
    expect(chip('Projects')).toBeUndefined(); // no chip row under the search box
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ })); // would crash with an update loop if the panel mispositioned itself
    const panel = await screen.findByRole('dialog', { name: /filters/i });
    for (const c of ['Projects', 'Tags', 'Most recent']) expect(chip(c, panel)).toBeDefined();
    fireEvent.click(chip('Projects', panel));
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(2);
    fireEvent.click(options[1]);
    await screen.findByText('Beta');
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(screen.getByRole('dialog', { name: /filters/i })).toBeInTheDocument(); // the panel survived the list shrinking
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('on a computer a tap outside a menu closes only the menu; one pick names the chip, two show a count', async () => {
    const { onClose } = mount(rows, { bridge: { tags: TAGS } });
    await screen.findByText('Alpha');
    fireEvent.click(chip('Tags'));
    const options = await screen.findAllByRole('option');
    fireEvent.click(options[1]); // options[0] is Pinned
    expect(within(chip(/^Research/)).getByText('Research')).toBeInTheDocument();
    fireEvent.click(options[2]);
    expect(chip('Tags').textContent?.replace(/\s+/g, ' ').trim()).toBe('Tags 2');
    const behind = vi.fn(); // something behind the menu that a click would otherwise reach
    document.body.addEventListener('click', behind);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(behind).not.toHaveBeenCalled(); // the tap was spent closing the menu, not the browser
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(document.body); // the next click is ordinary again
    expect(behind).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('click', behind);
  });

  it('a search that only finds chats hidden by Complete says how many and shows them on request', async () => {
    mount([rows[0], { ...rows[1], flags: { complete: true } }]);
    await screen.findByText('Alpha');
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'Beta' } });
    expect(await screen.findByText(/1 completed session is/i)).toBeInTheDocument();
    fireEvent.click(btn(/show complete/i));
    expect(await screen.findByText('Beta')).toBeInTheDocument();
  });

  // WHY: a press that closes a menu swallows the click it ends with, but a press may never make a click (right-click,
  // scroll-bar press). The swallow then stayed armed and ate the user's next real click; and a slow press must still
  // swallow its own release click. Time is faked so "slow" costs nothing.
  it('a press that closes a menu eats only its own click: a right-click or an unreleased press never eats the next real one', async () => {
    mount(rows, { bridge: { tags: TAGS } });
    await screen.findByText('Alpha');
    const behind = vi.fn();
    document.body.addEventListener('click', behind);
    const openMenu = async () => { fireEvent.click(chip('Tags')); expect((await screen.findAllByRole('option')).length).toBe(3); }; // Pinned, then the two tags
    try {
      await openMenu();
      vi.useFakeTimers();
      // A right-click outside closes the menu and makes no click; the next real click goes through.
      fireEvent.mouseDown(document.body, { button: 2 });
      fireEvent.contextMenu(document.body);
      fireEvent.mouseUp(document.body, { button: 2 });
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(screen.queryAllByRole('option')).toHaveLength(0);
      fireEvent.click(document.body);
      expect(behind).toHaveBeenCalledTimes(1);
      vi.useRealTimers();

      // A slow press (held for seconds) still swallows the click its release makes.
      await openMenu();
      vi.useFakeTimers();
      fireEvent.mouseDown(document.body);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      fireEvent.mouseUp(document.body);
      fireEvent.click(document.body);
      expect(behind).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      vi.useRealTimers();

      // A press that never reports its release (scroll bar): the NEXT press proves it is over, and that press's click goes through.
      await openMenu();
      fireEvent.mouseDown(document.body);
      fireEvent.mouseDown(document.body);
      fireEvent.mouseUp(document.body);
      fireEvent.click(document.body);
      expect(behind).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      document.body.removeEventListener('click', behind);
    }
  });
});

describe('previewing a chat before reopening it', () => {
  const idFor = (i: number) => `a3f2aaaa-1111-4111-8111-${String(i).padStart(12, '0')}`;
  const many = (n: number) => Array.from({ length: n }, (_, i) => chat({
    sessionId: idFor(i), name: `Conversation ${i}`, projectPath: '/tmp/youcoded', lastModified: Date.now() - i * 60_000,
    ...ran(`model-for-row-${i}`, 'anthropic'),
  }));
  const reader = () => vi.fn(async (req: { id: string }) => previewPage(req.id, [`text of ${req.id}`]));
  const wide = (sessions: any[], read = reader(), props?: Record<string, unknown>) => ({ ...mount(sessions, { bridge: { chatsearch: { read } }, props }), read });
  // The layer showing a conversation is the one not hidden.
  const isShown = (id: string) => {
    const layer = screen.queryByText(`text of ${id}`)?.closest('[style*="visibility"]') as HTMLElement | null;
    return !!layer && layer.style.visibility === 'visible';
  };
  const readsOf = (read: ReturnType<typeof reader>, id: string) => read.mock.calls.filter(([req]) => req.id === id).length;

  it('a chat opens in the panel instead of growing its card, and is read once however often you come back to it', async () => {
    const { read } = wide(many(3));
    expect(read).not.toHaveBeenCalled(); // the panel never opens a chat by itself
    fireEvent.click(await screen.findByText('Conversation 0'));
    await waitFor(() => expect(isShown(idFor(0))).toBe(true));
    expect(screen.getAllByRole('button', { name: /resume session/i })).toHaveLength(1); // the one in the panel's foot
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: idFor(0), projectSlug: 'proj' })); // main can open the file without a lookup
    fireEvent.click(screen.getByText('Conversation 1'));
    await waitFor(() => expect(isShown(idFor(1))).toBe(true));
    expect(isShown(idFor(0))).toBe(false);
    fireEvent.click(screen.getByText('Conversation 0'));
    await waitFor(() => expect(isShown(idFor(0))).toBe(true));
    expect(readsOf(read, idFor(0))).toBe(1);
    // Typing in the search box does not re-read what is on screen.
    for (const v of ['p', 'pe', 'per']) fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: v } });
    expect(readsOf(read, idFor(0))).toBe(1);
  });

  it('resting the pointer on a row reads it quietly so the click is instant, and the empty space beside a name also opens it', async () => {
    const { read } = wide(many(3));
    const card = (await screen.findByText('Conversation 2')).closest('.rounded-lg')!;
    fireEvent.pointerEnter(card, { pointerType: 'mouse' });
    await waitFor(() => expect(readsOf(read, idFor(2))).toBe(1));
    expect(isShown(idFor(2))).toBe(false); // warming is silent
    fireEvent.click(screen.getByText('Conversation 2'));
    await waitFor(() => expect(isShown(idFor(2))).toBe(true));
    expect(readsOf(read, idFor(2))).toBe(1);
    fireEvent.click((screen.getByText('Conversation 1').closest('button') as HTMLElement).parentElement!);
    await waitFor(() => expect(isShown(idFor(1))).toBe(true));
  });

  it('a click redraws only the cards whose highlight changed, and a 1,000-chat history draws a chunk at a time', async () => {
    wide(many(20));
    fireEvent.click(await screen.findByText('Conversation 0'));
    await waitFor(() => expect(isShown(idFor(0))).toBe(true));
    brandCalls.clear();
    fireEvent.click(screen.getByText('Conversation 1'));
    await waitFor(() => expect(isShown(idFor(1))).toBe(true));
    for (let i = 2; i < 20; i++) expect(brandCalls.get(`model-for-row-${i}`) ?? 0, `card ${i}`).toBe(0);
    expect(brandCalls.get('model-for-row-1') ?? 0).toBeGreaterThan(0);
    cleanup();
    const io = installFiringIntersectionObserver();
    try {
      wide(many(1000));
      await screen.findByText('Conversation 0');
      const drawn = () => screen.queryAllByText(/^Conversation \d+$/).length;
      const first = drawn();
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThanOrEqual(REVEAL_CHUNK);
      act(() => io.fireAll());
      expect(drawn()).toBeGreaterThan(first);
      expect(drawn()).toBeLessThanOrEqual(2 * REVEAL_CHUNK);
    } finally { io.restore(); }
  });

  it('the sheet waits for the transcript before it animates in, with the messages already there', async () => {
    const { claude, container } = wide(many(1));
    let release: (v: unknown) => void = () => {};
    claude.chatsearch.read = vi.fn((req: { id: string }) => new Promise((r) => { release = () => r(previewPage(req.id, ['why did it time out'])); }));
    fireEvent.click(await screen.findByText('Conversation 0'));
    await waitFor(() => expect(claude.chatsearch.read).toHaveBeenCalled());
    expect(container.querySelector('.switch-arrival')).toBeNull(); // still reading
    release(null);
    await waitFor(() => expect(container.querySelector('.switch-arrival')).not.toBeNull());
    expect(container.querySelector('.switch-arrival')!.textContent).toContain('why did it time out');
  });

  it('the header card tucks away when you scroll up, returns when you scroll down, and stays put for Load older and for keyboard focus', async () => {
    const { container } = wide(many(1));
    fireEvent.click(await screen.findByText('Conversation 0'));
    await waitFor(() => expect(container.querySelector('.preview-header-slide')).not.toBeNull());
    const strip = container.querySelector('.preview-header-slide')!;
    // Solid behind the card, so no half line of a message shows above or beside it.
    expect(strip).toHaveClass('preview-backdrop'); // styling-hook: the only handle jsdom gives on the solid backing behind the card
    const scroller = container.querySelector('[data-preview-id] .overflow-y-auto') as HTMLElement;
    const pos = { top: 1000, height: 3000 }; // jsdom lays nothing out, so position and height are driven by hand
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => pos.top });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => pos.height });
    const scrollTo = (top: number, height = pos.height) => { pos.top = top; pos.height = height; fireEvent.scroll(scroller); };
    scrollTo(1000); // the first scroll only takes a bearing
    expect(strip).not.toHaveAttribute('data-tucked');
    scrollTo(900);
    expect(strip).toHaveAttribute('data-tucked');
    scrollTo(903); // a nudge under the threshold moves nothing
    expect(strip).toHaveAttribute('data-tucked');
    scrollTo(1000);
    expect(strip).not.toHaveAttribute('data-tucked');
    scrollTo(0);
    expect(strip).toHaveAttribute('data-tucked');
    scrollTo(2000, 5000); // older messages land above and push the position down: nobody scrolled
    expect(strip).toHaveAttribute('data-tucked');
    act(() => { (strip.querySelector('button') as HTMLButtonElement).focus(); });
    expect(strip).not.toHaveAttribute('data-tucked');
  });

  // Card #190: a short conversation can never be scrolled, so room is kept under the card instead.
  describe('a conversation too short to scroll', () => {
    const layout = { natural: 300, client: 600, card: 64 };
    const isScroller = (el: Element) => el.matches('[data-preview-id] .overflow-y-auto');
    const proto = HTMLElement.prototype as any;
    const saved: Record<string, PropertyDescriptor | undefined> = {};
    let observers: Array<{ cb: ResizeObserverCallback; observed: Element[]; live: boolean }> = [];
    let savedRO: typeof ResizeObserver;
    const resize = () => act(() => { for (const o of observers) o.cb([], {} as ResizeObserver); });
    const setup = () => {
      Object.assign(layout, { natural: 300, client: 600, card: 64 });      for (const k of ['offsetHeight', 'clientHeight', 'scrollHeight']) saved[k] = Object.getOwnPropertyDescriptor(proto, k);
      Object.defineProperty(proto, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('preview-header-slide') ? layout.card : 0; } });
      Object.defineProperty(proto, 'clientHeight', { configurable: true, get(this: HTMLElement) { return isScroller(this) ? layout.client : 0; } });
      Object.defineProperty(proto, 'scrollHeight', { configurable: true, get(this: HTMLElement) {
        return isScroller(this) ? Math.max(layout.client, layout.natural + (this.style.paddingTop ? layout.card : 0)) : 0;
      } });
      observers = []; savedRO = window.ResizeObserver;
      window.ResizeObserver = class {
        private rec = { cb: undefined as unknown as ResizeObserverCallback, observed: [] as Element[], live: true };
        constructor(cb: ResizeObserverCallback) { this.rec.cb = cb; observers.push(this.rec); }
        observe(el: Element) { this.rec.observed.push(el); } unobserve() {} disconnect() { this.rec.live = false; }
      } as unknown as typeof ResizeObserver;
    };
    afterEach(() => {
      for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(proto, k, d); else delete proto[k]; }
      window.ResizeObserver = savedRO;
    });
    const open = async (sessions = many(1)) => {
      const view = wide(sessions);
      fireEvent.click(await screen.findByText('Conversation 0'));
      await waitFor(() => expect(view.container.querySelector('.preview-header-slide')).not.toBeNull());
      const scroller = view.container.querySelector(`[data-preview-id="${idFor(0)}"] .overflow-y-auto`) as HTMLElement;
      return { ...view, scroller, strip: view.container.querySelector('.preview-header-slide')! };
    };
    it('keeps room for the card above it, holds the card in place, and gives the room back when the content grows', async () => {
      setup();
      const { scroller, strip } = await open();
      await waitFor(() => expect(scroller.style.paddingTop).toContain(`${layout.card}px`)); // the card's measured height
      expect(scroller).toHaveAttribute('data-top-reserved');
      let top = 50;
      Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: () => {} });
      fireEvent.scroll(scroller);
      top = 0;
      fireEvent.scroll(scroller);
      expect(strip).not.toHaveAttribute('data-tucked'); // scrolling cannot slide it off the room kept for it
      layout.natural = 600; resize(); // exactly the visible height still fits
      expect(scroller).toHaveAttribute('data-top-reserved');
      layout.natural = 601; resize();
      expect(scroller.style.paddingTop).toBe('');
      expect(scroller).not.toHaveAttribute('data-top-reserved');
      layout.client = 900; resize(); // a taller window: it fits again
      expect(scroller).toHaveAttribute('data-top-reserved');
    });
    it('reserves nothing for a long conversation, and does not watch a chat kept loaded behind the one on screen', async () => {
      setup();
      layout.natural = 3000;
      const { scroller } = await open(many(2));
      expect(scroller.style.paddingTop).toBe('');
      expect(scroller).not.toHaveAttribute('data-top-reserved');
      const watched = (el: Element) => observers.some((o) => o.live && o.observed.includes(el));
      await waitFor(() => expect(watched(scroller)).toBe(true));
      fireEvent.click(await screen.findByText('Conversation 1'));
      await waitFor(() => expect(document.querySelector(`[data-preview-id="${idFor(1)}"] .overflow-y-auto`)).not.toBeNull());
      await waitFor(() => expect(watched(document.querySelector(`[data-preview-id="${idFor(1)}"] .overflow-y-auto`)!)).toBe(true));
      expect(scroller.isConnected).toBe(true); // still built, hidden
      expect(watched(scroller)).toBe(false);
    });
  });

  it('keeps showing each chat\'s own last model in the panel, not only the first one previewed', async () => {
    const rows = [
      native({ sessionId: idFor(1), name: 'First Chat', ...ran('gpt-5', 'openrouter') }),
      native({ sessionId: idFor(2), name: 'Second Chat', ...ran('claude-x', 'anthropic') }),
    ];
    wide(rows);
    fireEvent.click(await screen.findByText('First Chat'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent('GPT-5'));
    fireEvent.click(screen.getByText('Second Chat'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ })).toHaveTextContent('Claude X'));
  });

  it('a chat from another device previews but says it must be resumed where its folder lives; one not yet synced stays inert', async () => {
    const { read } = wide([chat({ sessionId: idFor(1), name: 'Elsewhere', missingProject: true, projectPath: '', projectSlug: '' }), chat({ sessionId: idFor(2), name: 'Syncing', notSyncedYet: true })]);
    fireEvent.click(await screen.findByText('Syncing'));
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Elsewhere'));
    await waitFor(() => expect(screen.getByText(/text of/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /resume session/i })).not.toBeInTheDocument();
  });

  it('keeps the previewed chat on its own model after the list is closed and reopened', async () => {
    const read = reader();
    const onResume = vi.fn().mockResolvedValue(true);
    installBridge([chat({ sessionId: idFor(1), name: 'Ask timeout', ...ran('claude-opus-5') })], { chatsearch: { read } });
    (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
    const view = (open: boolean) => <ResumeBrowser open={open} onClose={() => {}} onResume={onResume} defaultModel="sonnet" />;
    const { rerender } = render(view(true));
    fireEvent.click(await screen.findByText('Ask timeout'));
    await screen.findByText(`text of ${idFor(1)}`);
    await act(async () => { rerender(view(false)); });
    await act(async () => { rerender(view(true)); });
    const go = await resumeSession();
    await act(async () => { fireEvent.click(go); });
    expect(forwardedAlias(onResume)).toBe('opus[1m]');
  });

  it('an Antigravity chat previews in its own lane, labelled Antigravity (never Claude Code), and resumes on its own agent', async () => {
    const { read, onResume } = wide([chat({ sessionId: 'agy-0001', name: 'Agy chat', provider: 'antigravity' })]);
    onResume.mockResolvedValue(true);
    fireEvent.click(await screen.findByText('Agy chat'));
    await waitFor(() => expect(screen.getByText(COPY.paneSubtitle('antigravity'))).toBeInTheDocument());
    expect(screen.getByText('Antigravity · read-only')).toBeInTheDocument();
    expect(screen.queryByText(/Claude Code · read-only/)).toBeNull();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ provider: 'antigravity', id: 'agy-0001' }));
    // Its model is Antigravity's own, so no Claude model control; Resume names the provider so App takes that path.
    expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull();
    fireEvent.click(await resumeSession());
    await waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(onResume.mock.calls[0][6]).toBe('antigravity');
  });

  it.each([
    ['a narrow window', { narrow: true }],
    ['Android, even when the screen is wide', { android: true }],
  ])('stays single-column on %s: the card expands and nothing is read for a preview', async (_where, o: { narrow?: boolean; android?: boolean }) => {
    if (o.android) (window as any).__PLATFORM__ = 'android';
    const read = reader();
    mount(many(1), { narrow: o.narrow, bridge: { chatsearch: { read } } });
    fireEvent.click(await screen.findByText('Conversation 0'));
    await resumeSession();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('Welcome back', () => {
  const rows = (...extra: any[]) => [chat({ sessionId: 'sess-1', name: 'Session A' }), chat({ sessionId: 'sess-2', name: 'Session B' }), ...extra];
  const lostModel = (id: string, name: string) => native({ sessionId: id, name, ...ran('gpt-5', 'openai') }); // no provider here offers it
  const welcome = (sessions: any[], ids: string[], over: Record<string, unknown> = {}) => {
    const wb = { ids, onResumeMany: vi.fn().mockResolvedValue({ launched: [], needModel: [] }), onDone: vi.fn(), ...over };
    return { wb, ...mount(sessions, { props: { welcomeBack: wb }, bridge: { providers: PROVIDERS.slice(0, 1), catalog: CATALOG.slice(1, 2) } }) };
  };
  const tick = (name: string) => screen.findByRole('checkbox', { name: new RegExp(`reopen ${name}`, 'i') });
  const ticked = async (name: string) => { const c = await tick(name); await waitFor(() => expect(c).toHaveAttribute('aria-checked', 'true')); return c; };
  const resumeBtn = (re: RegExp) => screen.findByRole('button', { name: re });

  it('starts with every chat that can be reopened ticked, leaves the rest unticked and locked, and the button counts what is ticked', async () => {
    welcome(rows(chat({ sessionId: 'sess-3', name: 'Session C', missingProject: true }), chat({ sessionId: 'sess-4', name: 'Session D', notSyncedYet: true })), ['sess-1', 'sess-2', 'sess-3', 'sess-4']);
    await ticked('Session A'); await ticked('Session B');
    for (const n of ['C', 'D']) { // folder not on this device / transcript not synced yet
      const c = screen.getByRole('checkbox', { name: new RegExp(`reopen session ${n}`, 'i') });
      expect(c).toHaveAttribute('aria-checked', 'false');
      expect(c).toBeDisabled();
    }
    expect(await resumeBtn(/^resume 2$/i)).toBeInTheDocument(); // two of four are ticked
    fireEvent.click(screen.getByRole('checkbox', { name: /reopen session b/i }));
    expect(await resumeBtn(/^resume 1$/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /reopen session a/i }));
    expect(await resumeBtn(/^resume$/i)).toBeDisabled(); // nothing ticked
  });

  it('says "all" when every chat is ticked, and marking one complete unticks it', async () => {
    welcome(rows(), ['sess-1', 'sess-2']);
    const a = await ticked('Session A');
    expect(await resumeBtn(/resume all 2/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /mark session a complete/i }));
    await waitFor(() => expect(a).toHaveAttribute('aria-checked', 'false'));
  });

  it('cannot be dismissed by accident; Start fresh and an empty list both leave', async () => {
    const { wb, onClose, container } = welcome(rows(), ['sess-1', 'sess-2']);
    await ticked('Session A');
    fireEvent.keyDown(window, { key: 'Escape' });
    const scrim = container.ownerDocument.querySelector('.layer-scrim') ?? document.querySelector('.layer-scrim');
    expect(scrim).toBeTruthy();
    fireEvent.click(scrim as Element);
    expect(onClose).not.toHaveBeenCalled();
    expect(wb.onDone).not.toHaveBeenCalled();
    fireEvent.click(await resumeBtn(/start fresh/i));
    expect(wb.onDone).toHaveBeenCalled();
    cleanup();
    const empty = welcome([], []);
    await waitFor(() => expect(empty.wb.onDone).toHaveBeenCalled());
  });

  it('a partial Resume says how many reopened and why the rest stayed, and the line goes away on the next press or Start fresh', async () => {
    const sessions = [chat({ sessionId: 'sess-1', name: 'Session A' }), lostModel('sess-2', 'Session B'), lostModel('sess-3', 'Session C')];
    // Three presses, each answered differently by the resume.
    const onResumeMany = vi.fn()
      .mockResolvedValueOnce({ launched: ['sess-1'], needModel: ['sess-2', 'sess-3'] })
      .mockResolvedValueOnce({ launched: ['sess-2'], needModel: [] })
      .mockResolvedValueOnce({ launched: [], needModel: ['sess-3'] })
      .mockResolvedValueOnce({ launched: ['sess-3'], needModel: [] });
    const { wb } = welcome(sessions, ['sess-1', 'sess-2', 'sess-3'], { onResumeMany });
    await ticked('Session A');
    expect((await screen.findAllByText(/model/i)).length).toBeGreaterThan(0); // the cards of chats needing a model say so
    fireEvent.click(await resumeBtn(/resume all 3/i));
    // Two left, both for want of a model: the line says so and gives the count of those reopened.
    expect(await screen.findByText(/1 reopened.*2.*model/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /start fresh/i })); // Start fresh retires the line
    expect(wb.onDone).toHaveBeenCalled();
    expect(screen.queryByText(/1 reopened/i)).not.toBeInTheDocument();
    // Next press: the old line is replaced by this press's own result (one reopened, one left, not for a model).
    fireEvent.click(await resumeBtn(/resume all 2/i));
    expect(await screen.findByText(/1 reopened.*one left/i)).toBeInTheDocument();
    expect(screen.queryByText(/2.*model/i)).not.toBeInTheDocument();
    fireEvent.click(await resumeBtn(/^resume 1$/i));
    expect(await screen.findByText(/none reopened.*model/i)).toBeInTheDocument();
    fireEvent.click(await resumeBtn(/^resume 1$/i)); // a press that reopens everything clears the old line
    await waitFor(() => expect(screen.queryByText(/none reopened/i)).not.toBeInTheDocument());
  });

  it('names the missing model even when Resume is pressed before the up-front model check has answered', async () => {
    const onResumeMany = vi.fn().mockResolvedValue({ launched: ['sess-1'], needModel: ['sess-2'] });
    const never = { list: () => new Promise(() => {}), catalog: () => new Promise(() => {}) }; // the check never answers
    const wb = { ids: ['sess-1', 'sess-2'], onResumeMany, onDone: vi.fn() };
    mount([chat({ sessionId: 'sess-1', name: 'Session A' }), lostModel('sess-2', 'Session B')], { props: { welcomeBack: wb }, bridge: { extra: { providers: never } } });
    fireEvent.click(await resumeBtn(/resume all 2/i));
    expect(await screen.findByText(/1 reopened.*model/i)).toBeInTheDocument();
    expect(screen.getByText(/set up here/i)).toBeInTheDocument(); // the card itself now says it too (folded in from the resume's own answer)
  });

  it('offers back the Antigravity chats this computer has, also one whose folder is gone, and skips one it has no row for', async () => {
    const sessions = [chat({ sessionId: 'sess-1', name: 'Session A' }), chat({ sessionId: 'agy-gone-folder', name: 'Bake sale', provider: 'antigravity', projectPath: '/no/longer/here' })];
    const { wb } = welcome(sessions, ['sess-1', 'agy-gone-folder', 'agy-elsewhere']);
    await ticked('Bake sale');
    fireEvent.click(await resumeBtn(/resume all 2/i));
    await waitFor(() => expect(wb.onResumeMany).toHaveBeenCalledTimes(1));
    expect(wb.onResumeMany.mock.calls[0][0].map((r: { sessionId: string }) => r.sessionId).sort()).toEqual(['agy-gone-folder', 'sess-1']);
  });

  it('closes by itself when none of the chats it was to offer has a row here', async () => {
    const { wb } = welcome([], ['agy-elsewhere']);
    await waitFor(() => expect(wb.onDone).toHaveBeenCalled());
  });

  it("opening a row's details scrolls it into view, and nothing scrolls on mount", async () => {
    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    welcome([...rows(), chat({ sessionId: 'sess-3', name: 'Session C' })], ['sess-1', 'sess-2', 'sess-3']);
    await ticked('Session A');
    expect(spy).not.toHaveBeenCalled(); // no row grabs focus on its own
    fireEvent.click(btn(/organize session b/i));
    await screen.findByPlaceholderText(/tag/i);
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' }));
  });
});

describe('a slow load', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('says nothing at first, then "still loading" with Try again after 6 s; Try again asks again and restarts the wait', async () => {
    vi.useFakeTimers();
    const browse = vi.fn(() => new Promise(() => {})); // never answers
    mount([], { bridge: { extra: { session: { browse, setFlag: vi.fn(), setTag: vi.fn(), setNote: vi.fn() } } } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5900); });
    expect(screen.queryByText(/still loading/i)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText(/still loading/i)).toBeInTheDocument();
    const before = browse.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(browse.mock.calls.length).toBe(before + 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.queryByText(/still loading/i)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(screen.getByText(/still loading/i)).toBeInTheDocument();
  });
});

describe('reopening Resume', () => {
  const row = (id: string, name: string) => chat({ sessionId: id, name, projectSlug: 'p', projectPath: '/tmp/p' });

  async function reopen() {
    let answer!: (rows: unknown[]) => void;
    const browse = vi.fn()
      .mockResolvedValueOnce([row('a', 'Alpha'), row('b', 'Beta')])
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    let metaChanged!: (sid: string, meta: unknown) => void;
    (window as any).matchMedia = (q: string) => ({ matches: q === '(max-width: 639.98px)', media: q, addEventListener: () => {}, removeEventListener: () => {} });
    installBridge([], { extra: { session: { browse, setFlag: vi.fn() }, on: { sessionMetaChanged: (cb: typeof metaChanged) => { metaChanged = cb; return () => {}; } } } });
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
    await act(async () => { fireEvent.click(btn(/resume session/i)); });
  };

  it('closing hands keyboard focus back to what opened it', async () => {
    installBridge([]);
    const view = (open: boolean) => <><button>Opener</button><ResumeBrowser open={open} onClose={() => {}} onResume={() => {}} defaultModel="sonnet" /></>;
    const r = render(view(false));
    const opener = screen.getByRole('button', { name: 'Opener' });
    opener.focus(); fireEvent.keyDown(opener, { key: 'Enter' });
    r.rerender(view(true));
    await waitFor(() => expect(document.activeElement).not.toBe(opener));
    await act(async () => { r.rerender(view(false)); });
    expect(document.activeElement).toBe(opener);
  });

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
    try {
      await act(async () => { setConnectionMode('remote'); });
      await answer([row('a', 'Alpha')]);
      expect(screen.getByText('Zed')).toBeInTheDocument();
      expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    } finally { await act(async () => { setConnectionMode('local'); }); }
  });

  it('moves an open card to the model the new list names', async () => {
    const { onResume, answer } = await reopen();
    fireEvent.click(screen.getByText('Alpha'));
    await answer([{ ...row('a', 'Alpha'), ...ran('claude-opus-5') }]);
    await act(async () => { fireEvent.click(btn(/resume session/i)); });
    expect(forwardedAlias(onResume)).toBe('opus[1m]');
  });

  it('keeps a change that arrived while the new list was loading', async () => {
    const { answer, metaChanged } = await reopen();
    await metaChanged('b', { flag: 'complete', value: true });
    await answer([row('a', 'Alpha'), row('b', 'Beta')]);
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
  });
});
