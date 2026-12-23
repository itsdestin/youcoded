// @vitest-environment jsdom
// Settings, Permissions and Appearance say what is true on this computer.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act, renderHook } from '@testing-library/react';
import SkipPermissionsSection from '../src/renderer/components/assistant-settings/SkipPermissionsSection';
import { fallbackChoice } from '../src/renderer/components/assistant-settings/pages';
import AssistantSettingsRow from '../src/renderer/components/assistant-settings/AssistantSettings';
import ThemeButton from '../src/renderer/components/AppearanceSettings';
import { useNativePermissionCycle, usePermissionLatest } from '../src/renderer/hooks/usePermissionCycles';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('../src/renderer/components/ThemeScreen', () => ({ default: ({ showInfo }: { showInfo: boolean }) => <div>{showInfo ? 'info-body' : 'theme-body'}</div> }));
vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ activeTheme: { name: 'Midnight', tokens: {} } }) }));

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
});
afterEach(() => { cleanup(); delete (window as any).claude; });

const gone = { claudeCode: { status: async () => ({ state: 'not-installed' }) } };
const avail = {
  loaded: true,
  claudeStatus: { state: 'not-installed' as const },
  providers: [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }],
  catalog: [{ id: 'some/model', providerId: 'openrouter', label: 'Some' }],
};
const DEFAULTS = { skipPermissions: false, model: 'sonnet', projectFolder: '' };

describe('the default model with nothing picked and no Claude Code', () => {
  beforeEach(() => { (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES }; });
  it('is the model a new chat really opens on', () => {
    expect(fallbackChoice(DEFAULTS, avail)).toEqual({ runtime: 'native', providerId: 'openrouter', modelId: 'some/model' });
  });
  it('is nothing when nothing here can run', () => {
    expect(fallbackChoice(DEFAULTS, { ...avail, providers: [], catalog: [] })).toBeNull();
  });
  it('takes the first model of a provider that setup saved on its own', () => {
    localStorage.setItem('youcoded-runtime-default', 'native');
    localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: 'openrouter', modelId: '' }));
    expect(fallbackChoice(DEFAULTS, avail)).toEqual({ runtime: 'native', providerId: 'openrouter', modelId: 'some/model' });
  });
  it('stays Antigravity when that is what a new chat opens on, signed out or not', () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    expect(fallbackChoice(DEFAULTS, { ...avail, catalog: [{ id: 'x', providerId: 'antigravity', label: 'x', agy: { status: 'signed-out' } } as never] })).toEqual({ runtime: 'antigravity' });
  });
  it('stays Claude Code where it works', () => {
    expect(fallbackChoice(DEFAULTS, { ...avail, claudeStatus: { state: 'signed-in' } as never })).toEqual({ runtime: 'claude', alias: 'sonnet' });
  });
});

describe('the skip permissions switch', () => {
  it('is gone without Claude Code', async () => {
    (window as any).claude = gone;
    render(<SkipPermissionsSection defaults={{ skipPermissions: false }} onDefaultsChange={() => {}} />);
    await waitFor(() => expect(screen.queryByText('Enable skip permissions mode?')).toBeNull());
  });
});

describe('a press on the permission chip', () => {
  it('says what the new mode means', async () => {
    (window as any).claude = { native: { setPermissionMode: async (_i: string, m: string) => m } };
    const toast = vi.fn();
    const { result } = renderHook(() => {
      const latest = usePermissionLatest({ activeId: 'a', modes: new Map(), nativeModes: new Map([['a', 'ask' as const]]), models: new Map() });
      return useNativePermissionCycle({ latest, setNativePermissionModes: () => {}, gateFullAuto: (go) => go(), cycleNativeNow: () => false, toast });
    });
    await act(async () => { await result.current('a'); });
    expect(toast).toHaveBeenCalledWith('Auto edit: changes files without asking, still asks before most commands');
  });
});

describe('Appearance', () => {
  it('reopens on the main page after closing from the About page', async () => {
    (window as any).claude = {};
    render(<ThemeButton />);
    fireEvent.click(screen.getByText('Midnight'));
    fireEvent.click(screen.getByRole('button', { name: 'What is this?' }));
    expect(screen.getByText('info-body')).toBeInTheDocument();
    // Close, Escape and Android Back are the same onClose.
    fireEvent.click(screen.getByRole('button', { name: /^Close/ }));
    await waitFor(() => expect(screen.queryByText('info-body')).toBeNull());
    fireEvent.click(screen.getByText('Midnight'));
    expect(screen.getByText('theme-body')).toBeInTheDocument();
  });
});

describe('the every-chat instructions', () => {
  it('open from Assistant settings, in the editor that says open chats keep the old words', async () => {
    const listContext = vi.fn(async () => ({ ok: true, groups: [{ scope: 'global', files: [{ id: 'g', scope: 'global', kind: 'claude-md', label: 'CLAUDE.md', absolutePath: '/h/.claude/CLAUDE.md', timing: 'always-everywhere', editable: true, blastRadius: 'global' }] }] }));
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list: async () => [], catalog: async () => [] },
      models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
      on: { statusData: () => () => {} }, off: () => {},
      native: { supported: false },
      firstRun: { getState: async () => ({ authMode: 'oauth', currentStep: 'COMPLETE' }) },
      search: { list: async () => [] }, shell: { openExternal: () => {} }, syncSpaces: { onEvent: () => () => {} },
      folders: { list: async () => [{ path: '/h', nickname: 'Home', exists: true }] },
      project: { listContext, readContextFile: async () => ({ ok: true, content: 'be brief' }) },
    };
    render(<AssistantSettingsRow defaults={DEFAULTS} onDefaultsChange={() => {}} autoOpen autoOpenPage="general" />);
    fireEvent.click(await screen.findByText('Instructions for every chat'));
    expect(await screen.findByText(/Chats already open keep the old version\. Start a new chat to use it\./)).toBeInTheDocument();
    expect(listContext).toHaveBeenCalledWith('/h');
  });
});
