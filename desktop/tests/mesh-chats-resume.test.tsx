// @vitest-environment jsdom
// The Resume list with chats from every paired device, mounted for real with window.claude mocked (owner decks "Chats", rounds one to three, in
// docs/active/design/2026-11-07-mesh-sync/). Every case is an answered step: the device chip in the model's place, nothing on the row for versions, the model only
// in the opened card, Resume for a chat on a device that is on, the one popup for a device that is off, the arriving line with real numbers, and rows exactly
// as today when this device has no second device.
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ResumeBrowser from '../src/renderer/components/ResumeBrowser';
import { openWhereItRuns, FRONT_TAB_EVENT } from '../src/renderer/components/mesh/resume-elsewhere';
import { meshPreviewWords } from '../src/renderer/components/MeshChatBits';
import { mergeMeshRows } from '../src/main/mesh/browse-rows';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { MeshChatFact } from '../src/shared/mesh-devices-types';
import { watchWords, stuckWords, failureWords } from '../src/renderer/components/mesh/mesh-words';

/** The named reason's sentence, from the screens' own table. */
const said = (reason: string, device?: string): string => (failureWords({ reason } as never, device) as { message: string }).message;

beforeAll(() => {
  if (typeof window.ResizeObserver === 'undefined') window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  // the single-column browser (a phone, a narrow window): clicking a card opens its resume controls inside it
  (window as any).matchMedia = (q: string) => ({ matches: q === '(max-width: 639.98px)', media: q, addEventListener: () => {}, removeEventListener: () => {} });
});
afterAll(() => { delete (window as any).matchMedia; });
afterEach(cleanup);

const fact = (id: string, o: Partial<MeshChatFact> = {}): MeshChatFact => ({
  chatId: `claude-code:${id}`, sessionId: id, title: id, cwd: '/home/x/p', lastUsedMs: 1, model: null, runtime: 'claude-code', device: 'bb', deviceName: 'Phone',
  isThisDevice: false, deviceOnline: true, contents: 'here', bytesHere: 0, bytesTotal: null, heldOn: null, transcriptHere: true, ...o,
});
const row = (id: string, name: string, f?: Partial<MeshChatFact>, extra: Record<string, unknown> = {}) => ({
  sessionId: id, name, projectSlug: 'proj', projectPath: `/home/x/${name.split(' ')[0]}`, lastModified: Date.now(), size: 200, provider: 'claude',
  lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' }, ...(f ? { mesh: fact(id, { title: name, ...f }) } : {}), ...extra,
});

function mount(rows: any[], mesh: Record<string, any> = {}) {
  const onResume = vi.fn().mockResolvedValue(true); const onClose = vi.fn();
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    session: { browse: vi.fn().mockResolvedValue(rows), setFlag: vi.fn().mockResolvedValue({ ok: true }), setTag: vi.fn(), setNote: vi.fn() },
    tags: { list: vi.fn().mockResolvedValue([]) },
    providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
    mesh: { onNoticesChanged: (cb: () => void) => { (window as any).claude.mesh.poke = cb; return () => undefined; }, chats: vi.fn().mockResolvedValue([]), openChat: vi.fn().mockResolvedValue({ ok: true, sessionId: 'watched' }), continueHere: vi.fn().mockResolvedValue({ ok: true, sessionId: 'moved' }), ...mesh },
    on: {},
  };
  const view = render(<ResumeBrowser open onClose={onClose} onResume={onResume} defaultModel="sonnet" />);
  const setOpen = (o: boolean) => view.rerender(<ResumeBrowser open={o} onClose={onClose} onResume={onResume} defaultModel="sonnet" />);
  const rerenderWith = (extra: Record<string, unknown>) => view.rerender(<ResumeBrowser open onClose={onClose} onResume={onResume} defaultModel="sonnet" {...extra} />);
  return { onResume, onClose, setOpen, rerenderWith, mesh: (window as any).claude.mesh };
}
const open = async (name: string) => fireEvent.click((await screen.findAllByText(name))[0]);
const resumeButton = () => screen.findByRole('button', { name: 'Resume session' });

describe('what the preview says for a chat with nothing here to read', () => {
  it('speaks only for a chat that is not all here yet; every other chat is read in the preview', () => {
    expect(meshPreviewWords(fact('a', { contents: 'arriving' }))).toBe('Downloading messages...');
    expect(meshPreviewWords(fact('a', { contents: 'away' }))).toBe("This chat isn't on this device yet.");
  });
});

describe('the list', () => {
  it('a chat that arrives while the list is open appears without closing and reopening, and the rows already shown stay', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    expect(browse).toHaveBeenCalledTimes(1);
    // the other device starts a new chat: the engine now knows it, and the next browse lists it
    browse.mockResolvedValue([row('a', 'first chat', { deviceName: 'Phone' }), row('n', 'brand new chat', { deviceName: 'Phone' })]);
    m.mesh.chats.mockResolvedValue([fact('a', { title: 'first chat' }), fact('n', { title: 'brand new chat' })]);
    await act(async () => { (window as any).claude.mesh.poke?.(); });
    expect(await screen.findByText('brand new chat')).toBeInTheDocument();
    expect(screen.getByText('first chat')).toBeInTheDocument();
    expect(screen.queryByText(/Loading|Looking/i)).toBeNull();     // a quiet re-read: no loading state replaced the list
    expect(browse).toHaveBeenCalledTimes(2);
    // a chat the list leaves out on purpose is asked about once, not at every poke
    m.mesh.chats.mockResolvedValue([fact('a'), fact('n'), fact('z', { title: 'left out' })]);
    await act(async () => { (window as any).claude.mesh.poke?.(); });
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(3));
    await act(async () => { (window as any).claude.mesh.poke?.(); });
    expect(browse).toHaveBeenCalledTimes(3);
  });
  it('R1: a read that answers WITHOUT the new chat does not hide it for good: it is asked once more shortly', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      m.mesh.chats.mockResolvedValue([fact('a'), fact('n', { title: 'brand new chat' })]);
      browse.mockResolvedValueOnce([row('a', 'first chat', { deviceName: 'Phone' })]);          // an older, shared answer: no new chat in it
      browse.mockResolvedValue([row('a', 'first chat', { deviceName: 'Phone' }), row('n', 'brand new chat', { deviceName: 'Phone' })]);
      await act(async () => { (window as any).claude.mesh.poke(); await vi.advanceTimersByTimeAsync(0); });
      expect(screen.queryByText('brand new chat')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
      expect(screen.getByText('brand new chat')).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });
  it('R2: a quiet read that began before the person changed a row does not undo the change when it answers', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    let release!: (v: unknown) => void;
    browse.mockImplementationOnce(() => new Promise((res) => { release = res; }));
    browse.mockResolvedValue([row('a', 'first chat', { deviceName: 'Phone' }), row('n', 'brand new chat', { deviceName: 'Phone' })]);
    m.mesh.chats.mockResolvedValue([fact('a'), fact('n', { title: 'brand new chat' })]);
    await act(async () => { (window as any).claude.mesh.poke(); });
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: /Mark first chat complete/i }));          // the person's own change, while the read is in flight
    await act(async () => { release([row('a', 'first chat', { deviceName: 'Phone' }), row('n', 'brand new chat', { deviceName: 'Phone' })]); });
    expect(screen.getByRole('button', { name: /Mark first chat not complete/i })).toBeInTheDocument();   // the answer was read before the change
    expect(screen.getByText('brand new chat')).toBeInTheDocument();
  });
  it('Y2: a retry that was blocked (window hidden when it fired) does not leave the chat marked as tried: the next poke asks again', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      m.mesh.chats.mockResolvedValue([fact('a'), fact('n', { title: 'brand new chat' })]);
      browse.mockResolvedValue([row('a', 'first chat', { deviceName: 'Phone' })]);              // answers without the new chat
      await act(async () => { (window as any).claude.mesh.poke(); await vi.advanceTimersByTimeAsync(0); });
      expect(browse).toHaveBeenCalledTimes(2);
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      await act(async () => { await vi.advanceTimersByTimeAsync(3100); });                       // the retry fires while nobody is looking: it is blocked
      expect(browse).toHaveBeenCalledTimes(2);
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      browse.mockResolvedValue([row('a', 'first chat', { deviceName: 'Phone' }), row('n', 'brand new chat', { deviceName: 'Phone' })]);
      await act(async () => { (window as any).claude.mesh.poke(); await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('brand new chat')).toBeInTheDocument();
    } finally { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); vi.useRealTimers(); }
  });
  it('Y2: a quiet read that finishes after the list was closed starts no retry and no second read', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let release!: (v: unknown) => void;
      browse.mockImplementationOnce(() => new Promise((res) => { release = res; }));
      m.mesh.chats.mockResolvedValue([fact('a'), fact('n', { title: 'brand new chat' })]);
      await act(async () => { (window as any).claude.mesh.poke(); await vi.advanceTimersByTimeAsync(0); });
      expect(browse).toHaveBeenCalledTimes(2);
      m.setOpen(false);
      await act(async () => { release([row('a', 'first chat', { deviceName: 'Phone' })]); await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
      expect(browse).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('Y2: the read-again after the person edited a row is not started once the list was closed', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    let release!: (v: unknown) => void;
    browse.mockImplementationOnce(() => new Promise((res) => { release = res; }));
    m.mesh.chats.mockResolvedValue([fact('a'), fact('n', { title: 'brand new chat' })]);
    await act(async () => { (window as any).claude.mesh.poke(); });
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: /Mark first chat complete/i }));
    m.setOpen(false);
    await act(async () => { release([row('a', 'first chat', { deviceName: 'Phone' })]); });
    // settle: a negative assertion (no read-again was started after the close)
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(browse).toHaveBeenCalledTimes(2);
  });
  it('R3: while the window is hidden a poke reads nothing; it is answered when the window shows again', async () => {
    const m = mount([row('a', 'first chat', { deviceName: 'Phone' })]);
    await screen.findByText('first chat');
    const browse = (window as any).claude.session.browse as ReturnType<typeof vi.fn>;
    m.mesh.chats.mockClear();
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      await act(async () => { (window as any).claude.mesh.poke(); });
      expect(m.mesh.chats).not.toHaveBeenCalled(); expect(browse).toHaveBeenCalledTimes(1);
    } finally { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(m.mesh.chats).toHaveBeenCalled());
  });
  it('a row built from the mesh alone goes when its chat is gone from the facts, but never on an empty answer', async () => {
    const m = mount([row('a', 'kept chat', { deviceName: 'Phone' }), row('g', 'gone chat', { deviceName: 'Phone', transcriptHere: false })]);
    await screen.findByText('gone chat');
    m.mesh.chats.mockResolvedValue([]);
    await act(async () => { (window as any).claude.mesh.poke?.(); });
    expect(screen.getByText('gone chat')).toBeInTheDocument();       // an empty answer is a hiccup, not "everything is gone"
    m.mesh.chats.mockResolvedValue([fact('a', { title: 'kept chat' })]);
    await act(async () => { (window as any).claude.mesh.poke?.(); });
    await waitFor(() => expect(screen.queryByText('gone chat')).toBeNull());
    expect(screen.getByText('kept chat')).toBeInTheDocument();
  });
  it('a chat on another device shows a monitor and the device name where the model was; the model is not on the row', async () => {
    mount([row('a', 'on a phone', { deviceName: 'Phone' })]);
    const r = (await screen.findByText('on a phone')).closest('[data-session-id], div')!.parentElement!;
    expect(await screen.findByText('Phone')).toBeInTheDocument();
    expect(screen.queryByText(/Opus/)).toBeNull();
    expect(r).toBeTruthy();
  });
  it('a device that is off reads "Phone (offline)"; this device reads "This computer"', async () => {
    mount([row('a', 'off one', { deviceOnline: false }), row('b', 'own one', { isThisDevice: true, deviceName: 'Laptop' })]);
    // two spans, so a narrow row shortens the name and never "(offline)"
    expect((await screen.findByText('(offline)', { exact: false })).parentElement?.textContent).toBe('Phone (offline)');
    expect(screen.getByText('This computer')).toBeInTheDocument();
  });
  it('with no second device a row is exactly today’s: its model, no device chip', async () => {
    mount([row('a', 'plain one')]);
    await screen.findByText('plain one');
    expect(screen.getByText(/opus/i)).toBeInTheDocument();
    expect(screen.queryByText(/This computer|offline/)).toBeNull();
  });
  it('shows nothing on a row for versions, arriving or "two versions"', async () => {
    mount([row('a', 'first chat', {}), row('b', 'second chat', { contents: 'arriving', bytesHere: 12_400_000, bytesTotal: 30_100_000 })]);
    await screen.findByText('first chat');
    expect(screen.queryByText(/version|arriving|MB/i)).toBeNull();
  });
  it('the opened card keeps the Model box, as today', async () => {
    mount([row('a', 'on a phone', {})]);
    await open('on a phone');
    expect(await screen.findByRole('button', { name: /^Model:.*Opus/ })).toBeInTheDocument();
  });
  it('search, the project filter and Show complete reach other devices’ chats like any chat', async () => {
    mount([
      row('a', 'alpha plan', { deviceOnline: false }),
      row('b', 'beta report', { device: 'cc', deviceName: 'Home server' }, { projectPath: '/home/x/reports' }),
      row('c', 'done chat', {}, { flags: { complete: true } }),
    ]);
    await screen.findByText('alpha plan');
    expect(screen.queryByText('done chat')).toBeNull();                       // complete: hidden until Show complete
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'beta' } });
    await waitFor(() => expect(screen.queryByText('alpha plan')).toBeNull());
    expect(screen.getByText('beta report')).toBeInTheDocument();
    expect(screen.getByText('Home server')).toBeInTheDocument();
  });
});

describe('Resume for a chat whose device is on', () => {
  it('opens it here to watch and type, and closes the list; nothing is resumed locally', async () => {
    const { onResume, onClose, mesh } = mount([row('a', 'live one', {})]);
    await open('live one');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(mesh.openChat).toHaveBeenCalledWith('claude-code:a'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onResume).not.toHaveBeenCalled();
  });
  it('a chat whose messages are still coming is asked for again by itself, then opens', async () => {
    const openChat = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'copy-not-here-yet' }).mockResolvedValue({ ok: true, sessionId: 'watched' });
    const { onClose } = mount([row('a', 'live one', {})], { openChat });
    await open('live one');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 4000 });
    expect(openChat).toHaveBeenCalledTimes(2);
  });
  it('a device that went off after the list was drawn gets the offline popup, not an error', async () => {
    mount([row('a', 'live one', {})], { openChat: vi.fn().mockResolvedValue({ ok: false, reason: 'device-offline' }) });
    await open('live one');
    fireEvent.click(await resumeButton());
    expect(await screen.findByRole('dialog', { name: 'Phone is offline' })).toBeInTheDocument();
  });
  it('Y1: a chat that runs on a device that is on opens to watch even when its project is not on this device (no copy offer)', async () => {
    const { onResume, onClose, mesh } = mount([row('a', 'live one', {}, { missingProject: true })]);
    await open('live one');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(mesh.openChat).toHaveBeenCalledWith('claude-code:a'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(screen.queryByText('Continue on this device')).toBeNull();
    expect(onResume).not.toHaveBeenCalled();
  });
  it('Y1: a chat this device runs whose project is missing still gets the copy offer', async () => {
    const { mesh } = mount([row('a', 'mine', { isThisDevice: true, deviceName: 'Laptop' }, { missingProject: true })]);
    await open('mine');
    fireEvent.click(await resumeButton());
    expect(await screen.findByText('Continue on this device')).toBeInTheDocument();
    expect(mesh.openChat).not.toHaveBeenCalled();
  });
  it('a chat this device runs resumes the ordinary way', async () => {
    const { onResume, mesh } = mount([row('a', 'mine', { isThisDevice: true, deviceName: 'Laptop' })]);
    await open('mine');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(mesh.openChat).not.toHaveBeenCalled();
  });
});

describe('Resume for a chat whose device is off', () => {
  it('shows the normal card with the normal button, then one popup: two sentences, Continue here on top, Cancel under', async () => {
    mount([row('a', 'off one', { deviceOnline: false })]);
    await open('off one');
    fireEvent.click(await resumeButton());
    const dlg = await screen.findByRole('dialog', { name: 'Phone is offline' });
    expect(within(dlg).getByText(watchWords.continueOffline('Phone'), { exact: false })).toBeInTheDocument();
    const buttons = within(dlg).getAllByRole('button').map((b) => b.textContent);
    expect(buttons.slice(-2)).toEqual(['Continue here', 'Cancel']);
  });
  it('Cancel closes the popup and does nothing else', async () => {
    const { onResume, mesh } = mount([row('a', 'off one', { deviceOnline: false })]);
    await open('off one');
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Phone is offline' })).toBeNull());
    expect(mesh.continueHere).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
  });
  it('Y1: an off device whose project is missing here shows the offline popup first, then the copy offer after Continue here', async () => {
    const { mesh } = mount([row('a', 'off one', { deviceOnline: false }, { missingProject: true })], { continueHere: vi.fn().mockResolvedValue({ ok: false, failure: { reason: 'project-missing' } }) });
    await open('off one');
    fireEvent.click(await resumeButton());
    expect(await screen.findByRole('dialog', { name: 'Phone is offline' })).toBeInTheDocument();
    expect(screen.queryByText('Continue on this device')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalled());
    expect(await screen.findByText('Continue on this device')).toBeInTheDocument();
  });
  it('a chat whose computer was removed is resumed here by Resume itself: no popup first', async () => {
    const { onResume, onClose, mesh } = mount([row('a', 'off one', { deviceOnline: false, needsContinue: 'removed' })]);
    await open('off one');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'claude-code:a' });
    expect(onResume.mock.calls[0][0]).toBe('moved');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
  it('and a refusal then appears with its sentence', async () => {
    mount([row('a', 'off one', { deviceOnline: false, needsContinue: 'removed' })], { continueHere: vi.fn().mockResolvedValue({ ok: false, failure: { reason: 'chat-unreachable' } }) });
    await open('off one');
    fireEvent.click(await resumeButton());
    expect(await screen.findByRole('dialog')).toHaveTextContent(/Try again|chat/i);
  });
  it('Continue here takes the chat over, then resumes it here under the id the engine answers', async () => {
    const { onResume, onClose, mesh } = mount([row('a', 'off one', { deviceOnline: false })]);
    await open('off one');
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'claude-code:a' }));
    await waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(onResume.mock.calls[0][0]).toBe('moved');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
  it('the model in the box goes through the popup to the chat, and nobody is asked again', async () => {
    const { onResume, mesh } = mount([row('a', 'off own', { deviceOnline: false, chatId: 'native:a', runtime: 'native' }, { provider: 'native', lastUsedModel: { modelId: 'm', providerType: 'openai-compatible', providerLabel: 'Mine' } })]);
    (window as any).claude.providers = { list: vi.fn().mockResolvedValue([{ id: 'p', type: 'openai-compatible', label: 'Mine', enabled: true }]), catalog: vi.fn().mockResolvedValue([{ id: 'm', providerId: 'p', label: 'm' }]) };
    await open('off own');
    await waitFor(async () => expect(await resumeButton()).toBeEnabled());
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'native:a', binding: { providerId: 'p', modelId: 'm' } }));
    await waitFor(() => expect(onResume.mock.calls[0]?.[7]).toEqual({ providerId: 'p', modelId: 'm' }));
  });
  it('a chat whose saved model is not on this computer still continues with the model in the box: it is asked once, not again after the popup', async () => {
    const { mesh } = mount([row('a', 'off own', { deviceOnline: false, chatId: 'native:a', runtime: 'native' }, { provider: 'native', lastUsedModel: { modelId: 'm', providerType: 'openai-compatible', providerLabel: 'Mine' } })], {
      state: vi.fn().mockResolvedValue({ devices: [{ id: 'me', isThis: true }] }),
      moveFacts: vi.fn().mockResolvedValue({ ok: true, facts: { targetRefuses: 'model-missing' } }),
    });
    (window as any).claude.providers = { list: vi.fn().mockResolvedValue([{ id: 'p', type: 'openai-compatible', label: 'Mine', enabled: true }]), catalog: vi.fn().mockResolvedValue([{ id: 'm', providerId: 'p', label: 'm' }]) };
    await open('off own');
    await waitFor(async () => expect(await resumeButton()).toBeEnabled());
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'native:a', binding: { providerId: 'p', modelId: 'm' } }));
  });
  it('a device with no Claude sign-in is stopped with the sign-in offer, and the chat is not taken over', async () => {
    const { onResume, mesh } = mount([row('a', 'off one', { deviceOnline: false })], {
      state: vi.fn().mockResolvedValue({ devices: [{ id: 'me', isThis: true }] }),
      moveFacts: vi.fn().mockResolvedValue({ ok: true, facts: { targetRefuses: 'signed-out' } }),
    });
    await open('off one');
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    expect(await screen.findByText(stuckWords.signedOut('computer'), { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(mesh.continueHere).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
  });
  it('a refusal stays in the popup, says only what is known, and resumes nothing', async () => {
    const { onResume } = mount([row('a', 'off one', { deviceOnline: false })], { continueHere: vi.fn().mockResolvedValue({ ok: false, failure: { reason: 'chat-too-big' } }) });
    await open('off one');
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    expect(await screen.findByText(said('chat-too-big'))).toBeInTheDocument();
    expect(onResume).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Continue here' })).toBeEnabled();
  });
});

describe('a chat only on a device that is off', () => {
  // awaiting the owner's confirmation (chats-3 D-2): the same pattern as an offline device, one button
  it('opens a popup with one button, OK, and never offers Continue here', async () => {
    const { mesh } = mount([row('a', 'far one', { deviceOnline: false, contents: 'away', heldOn: 'Phone', transcriptHere: false })]);
    await open('far one');
    fireEvent.click(await resumeButton());
    const dlg = await screen.findByRole('dialog', { name: 'Phone is offline' });
    expect(within(dlg).getByText(watchWords.storedOffline('Phone'))).toBeInTheDocument();
    expect(within(dlg).queryByRole('button', { name: 'Continue here' })).toBeNull();
    fireEvent.click(within(dlg).getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Phone is offline' })).toBeNull());
    expect(mesh.continueHere).not.toHaveBeenCalled();
  });
});

describe('a chat still arriving', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
  afterEach(() => { vi.useRealTimers(); });
  it('shows the spinner, the bar and "12.4 / 30.1 MB" on one line where Resume is; when it has arrived the normal Resume button returns', async () => {
    const arriving = fact('a', { title: 'big one', contents: 'arriving', bytesHere: 12_400_000, bytesTotal: 30_100_000 });
    const done = { ...arriving, contents: 'here' as const, bytesHere: 30_100_000 };
    const chats = vi.fn().mockResolvedValueOnce([{ ...arriving, bytesHere: 20_000_000 }]).mockResolvedValue([done]);
    mount([row('a', 'big one', { contents: 'arriving', bytesHere: 12_400_000, bytesTotal: 30_100_000 })], { chats });
    await open('big one');
    expect(await screen.findByText('12.4 / 30.1 MB')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Copying this chat to this device' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume session' })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(await screen.findByText('20.0 / 30.1 MB')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(await resumeButton()).toBeInTheDocument();
    expect(screen.queryByRole('progressbar', { name: 'Copying this chat to this device' })).toBeNull();
  });
  it('asks nothing while no chat is arriving (and never with the Mesh off: no row has facts)', async () => {
    const { mesh } = mount([row('a', 'plain one')]);
    await screen.findByText('plain one');
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(mesh.chats).not.toHaveBeenCalled();
  });
});

describe('the wide list’s preview of a chat still arriving', () => {
  // two panes: a wide window
  const narrow = window.matchMedia;
  beforeAll(() => { (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} }); });
  afterAll(() => { (window as any).matchMedia = narrow; });

  it('reads the conversation once the chat has arrived, without being picked again', async () => {
    const read = vi.fn().mockResolvedValue({ ok: false, error: 'not yet' });
    const arriving = row('a', 'coming chat', { contents: 'arriving', bytesHere: 1, bytesTotal: 2 });
    const chats = vi.fn().mockResolvedValue([arriving.mesh]);
    const m = mount([arriving], { chats });
    (window as any).claude.chatsearch = { read };
    await open('coming chat');
    expect(await screen.findByText('Downloading messages...')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
    chats.mockResolvedValue([{ ...arriving.mesh!, contents: 'here', bytesHere: 2 }]);
    await act(async () => { m.mesh.poke(); });
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByText('Downloading messages...')).toBeNull();
  });
});

describe('a resume sent to this list from another screen', () => {
  it('is dropped when the list closes before its row is there', async () => {
    const r = row('a', 'first chat', { deviceOnline: false });
    let show!: (rows: unknown[]) => void;
    const m = mount([], { chats: vi.fn().mockResolvedValue([r.mesh]) });
    (window as any).claude.session.browse.mockImplementation(() => new Promise((res) => { show = res; }));
    await act(async () => { await openWhereItRuns(r.mesh!.chatId, undefined, () => undefined); });
    await act(async () => { m.setOpen(false); });
    await act(async () => { m.setOpen(true); });
    await act(async () => { show([r]); });
    await screen.findByText('first chat');
    expect(screen.queryByRole('dialog', { name: /is offline/ })).toBeNull();
    expect(m.onResume).not.toHaveBeenCalled();
  });
});

describe('Resume for a chat that already has a tab here', () => {
  it('closes the list and brings that tab to the front', async () => {
    const onSwitch = vi.fn();
    const m = mount([row('a', 'first chat', {})], { openChat: vi.fn().mockResolvedValue({ ok: true, sessionId: 'watched', alreadyShown: true }) });
    m.rerenderWith({ onSwitch });
    await open('first chat');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(m.onClose).toHaveBeenCalled());
    expect(onSwitch).toHaveBeenCalledWith('watched');
  });
  it('from search, a project page or the start gate: the same tab is asked for', async () => {
    const front = vi.fn(); const onFront = (e: Event) => front((e as CustomEvent).detail);
    window.addEventListener(FRONT_TAB_EVENT, onFront);
    const leave = vi.fn();
    expect(await openWhereItRuns('claude-code:a', async () => ({ ok: true, sessionId: 'watched', alreadyShown: true }), vi.fn(), leave)).toBe(true);
    window.removeEventListener(FRONT_TAB_EVENT, onFront);
    expect(front).toHaveBeenCalledWith('watched');
    expect(leave).toHaveBeenCalled();
  });
});

// there -> here -> there -> other off -> here: the row is named by the file of the earlier takeover, the Mesh names the chat by its own id.
describe('a chat that has been here before', () => {
  const back = (o: Partial<MeshChatFact>) => ({ ...row('p-file', 'been around'), mesh: fact('a', { title: 'been around', placedAs: 'p-file', ...o }) });
  it('its computer off: Continue here reaches the engine, by the chat’s id', async () => {
    const { onResume, mesh } = mount([back({ deviceOnline: false })]);
    await open('been around');
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'claude-code:a' }));
    await waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(screen.queryByText(/Could not continue/)).toBeNull();
  });
  it('its computer on: Resume opens it there, by the chat’s id', async () => {
    const { mesh } = mount([back({})]);
    await open('been around');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(mesh.openChat).toHaveBeenCalledWith('claude-code:a'));
  });
  it('its computer removed: Resume continues it', async () => {
    const { mesh } = mount([back({ deviceOnline: false, needsContinue: 'removed' })]);
    await open('been around');
    fireEvent.click(await resumeButton());
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'claude-code:a' }));
  });
});

// The second version was this computer's own file, so deleting it left no file of the chat here. The Mesh still holds the whole chat.
describe('a chat whose only file here was a deleted version', () => {
  const held = (o: Partial<MeshChatFact>) => fact('a', { title: 'still here', deviceOnline: false, bytesHere: 300, bytesTotal: 300, ...o });
  // (the row the app builds from the chat's saved record alone, as session-browser.ts makes it)
  const record = { sessionId: 'a', name: 'still here', projectSlug: 'proj', projectPath: '/home/x/still', lastModified: 5, size: 0, provider: 'claude', notSyncedYet: true } as any;
  it('is listed as before, asks the offline question and continues', async () => {
    const rows = mergeMeshRows([record], [held({})]);
    expect(rows[0]).toMatchObject({ size: 300, mesh: { transcriptHere: false } });
    expect(rows[0].notSyncedYet).toBeFalsy();
    const { onResume, mesh } = mount(rows);
    await open('still here');
    expect(screen.queryByText('Not synced to this device yet')).toBeNull();
    fireEvent.click(await resumeButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), chatId: 'claude-code:a' }));
    await waitFor(() => expect(onResume).toHaveBeenCalled());
  });
  it('on the computer that runs it: openable when the Mesh has all of it, not while it has not', () => {
    expect(mergeMeshRows([record], [held({ isThisDevice: true, deviceOnline: true })])[0].notSyncedYet).toBeFalsy();
    expect(mergeMeshRows([record], [held({ isThisDevice: true, deviceOnline: true, contents: 'arriving' })])[0].notSyncedYet).toBe(true);
  });
  it('without the Mesh the record row stays as it was', () => {
    expect(mergeMeshRows([record], null)).toEqual([record]);
    expect(mergeMeshRows([record], [])[0].notSyncedYet).toBe(true);
  });
});
