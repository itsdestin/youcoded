// @vitest-environment jsdom
// What the assistant screens say must match what the assistant is actually given and allowed to do.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../src/renderer/hooks/useOpenFilepath', () => ({ useOpenFilepath: () => vi.fn() }));

import SessionContextPopup from '../src/renderer/components/SessionContextPopup';
import AssistantStylesSection from '../src/renderer/components/AssistantStylesSection';
import SpecialistsSection from '../src/renderer/components/SpecialistsSection';
import { AUTOMATIC_SPECIALIST_MODEL_COPY } from '../src/renderer/components/SpecialistModelUnavailable';
import { OPEN_ASSISTANTS_EVENT, requestAssistantEdit, takeAssistantEditRequest } from '../src/renderer/components/open-assistants';
import { PAGES } from '../src/renderer/components/assistant-settings/pages';
import { TOOL_GROUPS } from '../src/shared/assistant-types';
import { NATIVE_TOOL_NAMES, CONDITIONAL_TOOL_NAMES } from '../src/shared/harness-manifest';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import type { SessionContext } from '../src/shared/types';

beforeEach(() => {
  vi.stubGlobal('localStorage', queueBrowserStorage());
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    native: { supported: true, getStepGuard: async () => null },
    providers: { list: async () => [], catalog: async () => [] },
    models: { onDownloadProgress: () => () => {} },
    search: { list: async () => [] },
    folders: { list: async () => [] },
    on: { statusData: () => () => {} },
    off: () => {},
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; vi.unstubAllGlobals(); });

function popup(context: Partial<SessionContext>) {
  render(<SessionContextPopup open onClose={() => {}} sessionId="s1"
    context={{ assembledBy: 'youcoded', skills: [], tools: [], contextWindowTokens: 200_000, ...context } as SessionContext} />);
  fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
}

describe('the instructions viewer', () => {
  it('shows text in angle brackets exactly as the assistant was given it', () => {
    const text = 'Read ~/projects/<name>/notes.md first.\n\n<steer>: stay on the task\n\n<env note="now">\nDate: today\n</env>\n\nKeep `<b>` as code.';
    popup({ systemPromptSections: [{ id: 'preset', label: 'Its assistant', text }] });
    fireEvent.click(screen.getByText('Its assistant'));
    const shown = document.body.textContent!;
    for (const part of ['~/projects/<name>/notes.md', '<steer>: stay on the task', '<env note="now">', '</env>', '<b>']) {
      expect(shown).toContain(part);
    }
  });

  it('describes every built-in tool, never with filler', () => {
    const all = [...NATIVE_TOOL_NAMES, ...CONDITIONAL_TOOL_NAMES, 'ExitPlanMode'];
    popup({ tools: all });
    fireEvent.click(screen.getByText('Built into YouCoded'));
    for (const name of all) expect(screen.getByText(name)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('An action the assistant can take in this chat.');
  });

  it('marks the parts a copy cannot change as built in', () => {
    popup({ systemPromptSections: [
      { id: 'identity', label: 'Who it is', text: 'a' },
      { id: 'preset', label: 'Its assistant — Coder', text: 'b' },
    ] });
    expect(screen.getByText('Who it is').closest('button')).toHaveTextContent('Built in · 1 line');
    expect(screen.getByText('Its assistant — Coder').closest('button')).not.toHaveTextContent('Built in');
  });

  it('offers to edit your own assistant instead of making one', () => {
    popup({ assistantName: 'Study helper' });
    expect(screen.getByRole('button', { name: 'Edit Study helper' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make your own assistant' })).toBeNull();
  });
});

const own = { id: 'study', name: 'Study helper', description: '', instructions: 'Help.', toolGroups: [], permissionMode: 'ask', builtin: false };

describe('your assistants', () => {
  it('opens the assistant the viewer asked to edit', async () => {
    (window as any).claude.assistants = { list: async () => ({ assistants: [own], skipped: [] }) };
    popup({ assistantName: 'Study helper' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit Study helper' }));
    cleanup();
    render(<AssistantStylesSection />);
    const dialog = await screen.findByRole('dialog', { name: 'Edit assistant' });
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Study helper');
  });

  // The buddy window can ask while this page is already on screen in the main window.
  it('opens it when the page is already showing, and holds no request for later', async () => {
    (window as any).claude.assistants = { list: async () => ({ assistants: [own], skipped: [] }) };
    render(<AssistantStylesSection />);
    await screen.findByText('Study helper');
    const ask = () => act(() => { requestAssistantEdit('Study helper'); window.dispatchEvent(new CustomEvent(OPEN_ASSISTANTS_EVENT)); });
    ask();
    // The list can be drawn a moment before the page starts listening; the request is then picked up as it does.
    const dialog = await screen.findByRole('dialog', { name: 'Edit assistant' });
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Typed' } });
    ask();
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Typed');
    expect(takeAssistantEditRequest()).toBeNull();
  });

  it('brings the field with the error into view and focuses it', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function () { scrolled(this); };
    (window as any).claude.assistants = {
      list: async () => ({ assistants: [], skipped: [] }),
      save: async () => ({ ok: false, field: 'instructions', error: 'Write some instructions.' }),
    };
    render(<AssistantStylesSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'New assistant' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const field = screen.getByLabelText('Instructions');
    await waitFor(() => expect(field).toHaveFocus());
    expect(scrolled).toHaveBeenCalled();
    delete (Element.prototype as any).scrollIntoView;
  });

  it('says under the Web switch that Browser also goes online', () => {
    expect(TOOL_GROUPS.find((g) => g.id === 'web')!.hint).toContain('Browser also goes online');
  });
});

describe('default model warning', () => {
  const general = (startModel?: unknown) => render(<>{PAGES.find((p) => p.id === 'general')!.render({
    defaults: { skipPermissions: false, model: 'sonnet', projectFolder: '', startModel }, onDefaultsChange: () => {}, goTo: () => {}, onClosePanel: () => {},
  } as any)}</>);
  const signedOut = () => { (window as any).claude.claudeCode = { status: vi.fn(async () => ({ state: 'signed-out' })) }; };

  it('is shown for a default the person chose, and only then', async () => {
    signedOut();
    general({ runtime: 'claude', alias: 'sonnet' });
    expect(await screen.findByText(/Your choice is kept/)).toBeInTheDocument();
    cleanup();
    signedOut();
    general();
    await waitFor(() => expect((window as any).claude.claudeCode.status).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Your choice is kept/)).toBeNull();
  });
});

describe('specialist models in Settings', () => {
  const show = async (type: string) => {
    (window as any).claude.providers = { list: vi.fn(async () => [{ id: type, type, label: type, ready: true }]), catalog: async () => [] };
    (window as any).claude.specialists = {
      list: async () => ({ definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' } }),
      getDelegatedModels: async () => ({ budget: null, frontier: null }),
    };
    render(<SpecialistsSection cwd={`cwd-${type}`} />);
    return within(await screen.findByTestId('tier-row-budget'));
  };

  it('keeps "chosen automatically" where a provider has a default', async () => {
    const row = await show('openrouter');
    expect(await row.findByText(AUTOMATIC_SPECIALIST_MODEL_COPY)).toBeInTheDocument();
  });

  it('asks for a model when none can be chosen automatically', async () => {
    const row = await show('local-engine');
    expect(await row.findByText(/A model is needed/)).toBeInTheDocument();
    expect(row.queryByText(AUTOMATIC_SPECIALIST_MODEL_COPY)).toBeNull();
  });
});
