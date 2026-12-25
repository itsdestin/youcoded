// @vitest-environment jsdom
// Antigravity create flow (slice 2b): the chooser row, the create payload, and the words for each stable error code.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { AgyStartError } from '../src/renderer/components/AgyStartError';
import { agyErrorCopy } from '../src/renderer/utils/agy-error-copy';
import { buildSessionCreateArgs } from '../src/shared/session-create-args';
import { agyFolderMissing, formatAgyError, type AgyErrorCode } from '../src/shared/agy-errors';
import { AgyNoticeDialog } from '../src/renderer/components/AgyNoticeDialog';
import { noteAgyNotice, resetAgyNotice } from '../src/renderer/state/agy-notice';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(cleanup);

function bridge() {
  (globalThis as any).window.claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    models: { onDownloadProgress: () => () => {} },
  };
}

describe('the provider chooser offers Antigravity', () => {
  it('lists exactly "Antigravity" when the create form asks for it, and picking it chooses the antigravity runtime', async () => {
    bridge();
    const onSelect = vi.fn();
    render(<ModelPicker value={null} onSelect={onSelect} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Antigravity/ }));
    expect(onSelect.mock.calls[0][0]).toEqual({ runtime: 'antigravity' });
  });

  it('does not list it where a conversation cannot change agent (resume, naming, model switch)', async () => {
    bridge();
    render(<ModelPicker value={null} onSelect={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await screen.findByText(/Sonnet/);
    expect(screen.queryByRole('button', { name: /^Antigravity/ })).toBeNull();
  });
});

const agyRow = (id: string, label: string, status = 'ready', extra: Record<string, unknown> = {}) => ({ id, providerId: 'antigravity', label, agy: { status, ...extra } });
const LEVELS = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }];
// One row per model FAMILY (never per level), as main/agy/catalog-rows.ts sends them.
const MODELS = [agyRow('gemini-4-neon', 'Gemini 4 Neon', 'ready', { current: true, levels: LEVELS }), agyRow('claude-opus-5-5', 'Claude Opus 5.5', 'ready', { levels: LEVELS }), agyRow('gemini-pro-orchestrator', 'Orchestrator (Carbon)', 'ready', { levels: [] })];
function bridgeWith(catalog: unknown[]) {
  bridge();
  (globalThis as any).window.claude.providers.catalog = vi.fn().mockResolvedValue(catalog);
}
const pickerRows = () => screen.getAllByRole('button').filter((b) => /· Google$/.test(b.textContent ?? ''));

describe('the picker lists the models agy itself offers', () => {
  it("one row per model family, agy's own name verbatim, no level in the row and in agy's own order, and picking one chooses that model", async () => {
    bridgeWith(MODELS);
    const onSelect = vi.fn();
    render(<ModelPicker value={null} onSelect={onSelect} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await screen.findByRole('button', { name: /^Claude Opus 5\.5/ });
    expect(pickerRows().map((b) => b.textContent)).toEqual(['Gemini 4 Neon · Google', 'Claude Opus 5.5 · Google', 'Orchestrator (Carbon) · Google']);
    expect(screen.queryByRole('button', { name: /^Antigravity ·/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Claude Opus 5\.5/ }));
    expect(onSelect.mock.calls[0][0]).toEqual({ runtime: 'antigravity', modelId: 'claude-opus-5-5' });
  });

  it('the rows come after the Claude Code rows, and never take the Claude Code mark', async () => {
    bridgeWith(MODELS);
    const { container } = render(<ModelPicker value={null} onSelect={() => {}} includeAntigravity includeClaude />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await screen.findByRole('button', { name: /^Claude Opus 5\.5/ });
    const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(labels.findIndex((t) => t.startsWith('Sonnet'))).toBeLessThan(labels.findIndex((t) => t.startsWith('Gemini 4 Neon')));
    const opus = screen.getByRole('button', { name: /^Claude Opus 5\.5/ });
    expect(opus.querySelector('svg[data-icon="claudecode"], [data-provider-icon="claudecode"]')).toBeNull();
    expect(container).toBeTruthy();
  });

  it("the selected row is the chosen model, not just 'Antigravity'", async () => {
    bridgeWith(MODELS);
    render(<ModelPicker value={{ runtime: 'antigravity', modelId: 'claude-opus-5-5' }} onSelect={() => {}} includeAntigravity />);
    expect(await screen.findByRole('button', { name: /^Model:/ })).toHaveTextContent('Claude Opus 5.5');
  });

  it("with no list yet (the one-time fetch is running) it keeps the single 'Antigravity' row, which means agy's default", async () => {
    bridgeWith([agyRow('', 'Antigravity', 'unknown', { placeholder: true, probing: true })]);
    const onSelect = vi.fn();
    render(<ModelPicker value={null} onSelect={onSelect} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Antigravity/ }));
    expect(onSelect.mock.calls[0][0]).toEqual({ runtime: 'antigravity' });
  });

  it('asks for news of Antigravity only once its models are on show: an open list, or a form already standing on one', async () => {
    bridgeWith(MODELS);
    const asked = () => ((globalThis as any).window.claude.providers.catalog as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    const closed = render(<ModelPicker value={{ runtime: 'claude', alias: 'sonnet' }} onSelect={() => {}} includeAntigravity />);
    await vi.waitFor(() => expect(asked()).toEqual([undefined]));
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await vi.waitFor(() => expect(asked()).toEqual([undefined, { antigravity: true }]));
    closed.unmount();
    bridgeWith(MODELS);
    render(<ModelPicker value={{ runtime: 'antigravity' }} onSelect={() => {}} includeAntigravity />);
    await vi.waitFor(() => expect(asked()).toEqual([{ antigravity: true }]));
  });

  it('a definite signed-out greys every row with the reason; unknown never greys', async () => {
    bridgeWith(MODELS.map((m) => ({ ...m, agy: { ...m.agy, status: 'signed-out' } })));
    const out = render(<ModelPicker value={null} onSelect={() => {}} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await screen.findByText('Claude Opus 5.5', { exact: false });
    expect(pickerRows().every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getAllByText('Sign in to use').length).toBe(3);
    out.unmount();
    bridgeWith(MODELS.map((m) => ({ ...m, agy: { ...m.agy, status: 'unknown' } })));
    render(<ModelPicker value={null} onSelect={() => {}} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await screen.findByText('Claude Opus 5.5', { exact: false });
    expect(pickerRows().some((b) => (b as HTMLButtonElement).disabled)).toBe(false);
  });

  it('not-installed greys the rows and says so', async () => {
    bridgeWith(MODELS.map((m) => ({ ...m, agy: { ...m.agy, status: 'not-installed' } })));
    render(<ModelPicker value={null} onSelect={() => {}} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
    await screen.findByText('Claude Opus 5.5', { exact: false });
    expect(screen.getAllByText('Antigravity not installed').length).toBe(3);
  });
});

describe('the create payload', () => {
  it("an antigravity create carries agy's own model id, no skip-permissions, no binding and no preset", () => {
    const args = buildSessionCreateArgs({
      name: 'New Session', cwd: '/p', runtime: 'antigravity', model: 'claude-opus-5-5', skipPermissions: true,
      binding: { providerId: 'p', modelId: 'm' }, preset: 'coder',
    });
    expect(args).toMatchObject({ provider: 'antigravity', skipPermissions: false, model: 'claude-opus-5-5' });
    expect(args.binding).toBeUndefined();
    expect(args.preset).toBeUndefined();
  });
});

describe('each stable error code has its own accurate words and the right buttons', () => {
  const codes: AgyErrorCode[] = ['not-installed', 'auth-required', 'spawn-failed', 'crashed-on-start', 'start-failed', 'folder-missing', 'no-saved-chat'];
  const wrap = (code: AgyErrorCode, detail = '') => `Error invoking remote method 'session:create': Error: ${formatAgyError(code, 'agy said so', detail)}`;

  it('maps every code (and nothing else) to a copy', () => {
    for (const code of codes) expect(agyErrorCopy(wrap(code))?.code).toBe(code);
    expect(agyErrorCopy("Couldn't start")).toBeNull();
    expect(agyErrorCopy(undefined)).toBeNull();
  });

  it('not-installed says only that (the box offers Install Antigravity); auth-required asks for the sign-in and never for a terminal', () => {
    expect(agyErrorCopy(wrap('not-installed'))!.message).toBe("Antigravity isn't installed on this computer, or can't be run.");
    bridge();
    expect(agyErrorCopy(wrap('auth-required'))!.message).toBe('Antigravity needs you to sign in.');
    for (const code of codes) expect(agyErrorCopy(wrap(code))!.message).not.toMatch(/terminal|run agy/i);
  });

  it("a missing folder is named in the sentence itself, with nothing to unfold and nothing to report", () => {
    const c = agyErrorCopy(`Error: ${formatAgyError('folder-missing', agyFolderMissing('/work/garden'))}`)!;
    expect(c).toEqual({ code: 'folder-missing', message: "This chat's folder wasn't found at /work/garden. Put it back, then try again.", canRetry: true, canReport: false });
  });

  it('crash/spawn/start failures show the computer\'s own words under Details, never a guessed cause', () => {
    const c = agyErrorCopy(wrap('crashed-on-start', 'exit code 1\nstderr: boom'))!;
    expect(c.details).toContain('stderr: boom');
    expect(c.message).not.toMatch(/because/i);
  });

  // auth-required has the sign-in itself instead of Try again (agy-sign-in.test.tsx).
  it.each(codes.filter((c) => c !== 'no-saved-chat' && c !== 'auth-required'))('%s renders Try again', (code) => {
    const onRetry = vi.fn();
    render(<AgyStartError copy={agyErrorCopy(wrap(code))!} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('no-saved-chat cannot be retried: it offers Report bug only', () => {
    render(<AgyStartError copy={agyErrorCopy(wrap('no-saved-chat'))!} onRetry={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: /report bug/i })).toBeInTheDocument();
  });
});

describe('the new-session form hands the chosen Antigravity model to create', () => {
  it("SessionStrip's Create passes agy's model id with the antigravity runtime (and an empty model for agy's default)", async () => {
    const { default: SessionStrip } = await import('../src/renderer/components/SessionStrip');
    const { ArtifactProvider } = await import('../src/renderer/state/ArtifactContext');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 });
    (HTMLCanvasElement.prototype as any).getContext = () => ({ measureText: (t: string) => ({ width: t.length * 7 }), font: '' });
    if (!document.getElementById('root')) { const r = document.createElement('div'); r.id = 'root'; document.body.appendChild(r); }
    bridgeWith(MODELS);
    Object.assign((globalThis as any).window.claude, {
      tags: { list: async () => [] }, session: { getMeta: async () => ({ tags: [], flags: {}, note: '' }) }, on: { tagsChanged: () => () => {} },
      platformFacts: { platform: 'linux', wayland: false },
    });
    const onCreateSession = vi.fn();
    render(
      <ArtifactProvider value={{ state: {} as any, dispatch: vi.fn() } as any}>
        <SessionStrip sessions={[{ id: 'a', name: 'alpha', cwd: '/p', status: 'active', permissionMode: 'normal' } as any]} activeSessionId="a" onSelectSession={vi.fn()} onCreateSession={onCreateSession} onCloseSession={vi.fn()}
          onOpenResumeBrowser={vi.fn()} onReorderSessions={vi.fn()} myWindowId={1} />
      </ArtifactProvider>,
    );
    fireEvent.click(await screen.findByLabelText('All sessions'));
    fireEvent.click(await screen.findByText('New session'));
    fireEvent.click((await screen.findAllByRole('button', { name: /^Model:/ }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5/ }));
    fireEvent.click(screen.getByRole('button', { name: /Create session/ }));
    await waitFor(() => expect(onCreateSession).toHaveBeenCalled());
    const call = onCreateSession.mock.calls[0];
    expect(call[2]).toBe('claude-opus-5-5');
    expect(call[3]).toBe('antigravity');
  });

  it('the notice comes before the form closes: Cancel leaves the form as it was, Continue starts the chat', async () => {
    const { default: SessionStrip } = await import('../src/renderer/components/SessionStrip');
    const { ArtifactProvider } = await import('../src/renderer/state/ArtifactContext');
    bridgeWith(MODELS);
    Object.assign((globalThis as any).window.claude, {
      tags: { list: async () => [] }, session: { getMeta: async () => ({ tags: [], flags: {}, note: '' }) }, on: { tagsChanged: () => () => {} },
      platformFacts: { platform: 'linux', wayland: false },
    });
    resetAgyNotice();
    noteAgyNotice({ needed: true, plugin: true });
    const onCreateSession = vi.fn();
    render(
      <ArtifactProvider value={{ state: {} as any, dispatch: vi.fn() } as any}>
        <SessionStrip sessions={[{ id: 'a', name: 'alpha', cwd: '/p', status: 'active', permissionMode: 'normal' } as any]} activeSessionId="a" onSelectSession={vi.fn()} onCreateSession={onCreateSession} onCloseSession={vi.fn()}
          onOpenResumeBrowser={vi.fn()} onReorderSessions={vi.fn()} myWindowId={1} />
        <AgyNoticeDialog />
      </ArtifactProvider>,
    );
    fireEvent.click(await screen.findByLabelText('All sessions'));
    fireEvent.click(await screen.findByText('New session'));
    fireEvent.click((await screen.findAllByRole('button', { name: /^Model:/ }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5/ }));
    fireEvent.click(screen.getByRole('button', { name: /Create session/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    const createAgain = await screen.findByRole('button', { name: /Create session/ });
    // The list draws again with the form, so its name may arrive a moment after the pick itself.
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Model:/ })[0]).toHaveTextContent('Claude Opus 5.5'));
    expect(onCreateSession).not.toHaveBeenCalled();
    fireEvent.click(createAgain);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(onCreateSession).toHaveBeenCalledOnce());
    expect(onCreateSession.mock.calls[0].slice(2, 4)).toEqual(['claude-opus-5-5', 'antigravity']);
    resetAgyNotice();
  });
});

describe('the closed picker button names an Antigravity model by agy\'s own name', () => {
  it('shows the name from the catalog, not the raw id, where the Antigravity rows are not offered (model switch)', async () => {
    bridgeWith(MODELS);
    render(<ModelPicker value={{ runtime: 'antigravity', modelId: 'claude-opus-5-5' }} onSelect={() => {}} />);
    const button = await screen.findByRole('button', { name: /^Model:/ });
    await waitFor(() => expect(button.textContent).toContain('Claude Opus 5.5'));
    expect(button.textContent).not.toContain('claude-opus-5-5');
  });
});
