// @vitest-environment jsdom
// Choosing from the command and skill list must not erase what was written: only a "/" search is the list's to clear.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { AGY_ID, agySession, mountAgyApp } from './helpers/mount-agy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(() => { cleanup(); resetFloatingNotices(); vi.restoreAllMocks(); });

const box = () => screen.getByPlaceholderText(/Message/) as HTMLTextAreaElement;
const skill = (id: string, prompt: string) => ({ id, displayName: id, description: `${id} skill`, category: 'work', prompt, source: 'self', type: 'prompt', visibility: 'private' });

async function mount(provider: string) {
  const sent: string[] = [];
  const over = (api: any, with_: Record<string, unknown>) => new Proxy(api, { get: (t, k) => (k in with_ ? with_[k as string] : Reflect.get(t, k)) });
  let side: ((e: any) => void) | undefined;
  await mountAgyApp({ sessions: [agySession({ provider })], beforeRender: () => {
    const { skills, on } = window.claude as any;
    (window.claude as any).on = over(on, { agySideUpdate: (cb: any) => { side = cb; return () => {}; } });
    (window.claude as any).skills = over(skills, { list: async () => [skill('plain-skill', 'Write a summary')] });
    window.claude.session = over(window.claude.session, { sendInput: (_id: string, text: string) => { sent.push(text); return true; } });
  } });
  await screen.findByPlaceholderText(/Message/);
  if (provider === 'antigravity') act(() => side!({ sessionId: AGY_ID, update: { kind: 'commands', commands: [{ name: 'goal', description: 'Set a goal', input: { hint: 'the goal' } }] } }));
  const compass = await screen.findByRole('button', { name: 'Browse skills' });
  const chooseFromCompass = async (card: string) => {
    fireEvent.click(compass);
    fireEvent.change(await screen.findByPlaceholderText(/Search/), { target: { value: card.replace('/', '') } });
    await act(async () => { fireEvent.click(await screen.findByText(card)); });
  };
  const type = (value: string) => act(() => { fireEvent.change(box(), { target: { value } }); });
  const attach = () => act(async () => { window.dispatchEvent(new CustomEvent('buddy:attach-file', { detail: { filePath: '/p/notes.txt' } })); });
  return { sent, chooseFromCompass, type, attach };
}

describe('choosing from the command and skill list', () => {
  it('from the compass leaves the half-written message and its files where they are', async () => {
    const { chooseFromCompass, type, attach } = await mount('claude');
    type('half a thought');
    await attach();
    await chooseFromCompass('plain-skill');
    expect(box().value).toBe('half a thought');
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
  });

  it('by typing "/" clears only the search, never the attached files', async () => {
    const { type, attach } = await mount('claude');
    await attach();
    type('/');
    type('/plain');
    await act(async () => { fireEvent.click(await screen.findByText('plain-skill')); });
    expect(box().value).toBe('');
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
  });

  it('an Antigravity command that takes words fills the box after a "/" search', async () => {
    const { type } = await mount('antigravity');
    type('/');
    type('/go');
    await act(async () => { fireEvent.click(await screen.findByText('/goal', { selector: 'button *' })); });
    expect(box().value).toBe('/goal ');
  });

  it('an Antigravity command that takes words says why it cannot fill a box that holds a draft', async () => {
    const { chooseFromCompass, type } = await mount('antigravity');
    type('half a thought');
    await chooseFromCompass('/goal');
    expect(box().value).toBe('half a thought');
    expect(await screen.findByText('Send or clear your message first, then choose /goal.')).toBeInTheDocument();
  });
});
