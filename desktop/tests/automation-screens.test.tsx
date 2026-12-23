// @vitest-environment jsdom
// The check popup and Automation details, as a person uses them: what is shown before Turn on, and what the
// details popup does with runs, links, typed times and limits.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { AutomationCheckDialog } from '../src/renderer/components/automations/AutomationCheckDialog';
import { AutomationDetails } from '../src/renderer/components/automations/AutomationDetails';
import type { AutomationRun, AutomationSummary } from '../src/shared/automation-types';
import { AutomationsView } from '../src/renderer/components/automations/AutomationsView';
import { refreshAutomations } from '../src/renderer/components/automations/use-automations';
import { ChatProvider } from '../src/renderer/state/chat-context';

const job = (over: Partial<AutomationSummary> = {}): AutomationSummary => ({
  id: 'one', name: 'Morning note', instruction: 'Write it.', links: [], start: { kind: 'schedule', every: 'day', at: '7:00' },
  model: 'Scripted', subscription: false, runsOn: { runtime: 'native', providerId: 'p', modelId: 'm' },
  tools: [
    { id: 't1', kind: 'command', label: 'Write the morning file', source: 'Your computer', exact: 'echo hi > ~/morning.txt', mode: 'ask' },
    { id: 't2', kind: 'folder', label: 'See the files in a folder', source: 'Your computer', exact: '~/Downloads', mode: 'allow' },
  ],
  whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new', unlisted: { sites: 'never', commands: 'never' },
  devices: [], notify: { needs: true, news: true, fails: true }, limit: 5, enabled: true, usage: { dollars: 0, tokens: 0 }, ...over,
});

const run = (id: string): AutomationRun => ({ id, when: 'Today at 7:00', outcome: 'done', summary: 'ok', tokens: 10, seconds: 1 });

let saved: AutomationSummary[];
let propose: (j: AutomationSummary) => void;
let runs: AutomationRun[];
beforeEach(() => {
  saved = []; runs = [run('a'), run('b')];
  // Drafts are kept by id between popups; every test here proposes the same id.
  window.localStorage?.clear();
  (window as any).claude = {
    automations: {
      list: async () => [], onChanged: () => () => {}, onProposed: (cb: typeof propose) => { propose = cb; return () => {}; },
      save: async (j: AutomationSummary) => { saved.push(j); return [j]; },
      runs: async () => runs,
    },
    pages: { list: async () => [{ id: 'personal:budget', name: 'Budget', description: '', icon: 'money', home: { kind: 'personal' }, pinned: false, updatedAt: '', htmlStamp: 1 }], onChanged: () => () => {} },
    artifacts: { listProjectsIndex: async () => ({ ok: true, projects: [{ name: 'garden', path: '/p/garden' }] }) },
    providers: { list: async () => [], catalog: async () => [] },
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; });

const details = (j: AutomationSummary, over: Partial<Parameters<typeof AutomationDetails>[0]> = {}) => (
  <AutomationDetails job={j} isNew={false} tab="settings" onTab={() => {}} onClose={() => {}} addMenuOpen={false} onAddMenu={() => {}} {...over} />
);

describe('Check this automation', () => {
  it('shows the command and the folder being allowed, not just their names', async () => {
    render(<AutomationCheckDialog />);
    act(() => propose(job()));
    expect(screen.getByText('echo hi > ~/morning.txt')).toBeInTheDocument();
    expect(screen.getByText('~/Downloads')).toBeInTheDocument();
  });

  it('offers no money limit for a model on a subscription', () => {
    render(<AutomationCheckDialog />);
    act(() => propose(job({ subscription: true })));
    expect(screen.queryByLabelText('Monthly limit in dollars')).toBeNull();
  });
});

describe('Automation details', () => {
  it('counts the runs there really are', async () => {
    render(details(job({ lastRun: run('b') })));
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Runs/ }).textContent).toBe('Runs 2'));
  });

  it('shows a run that happens while the popup is open', async () => {
    const view = render(details(job({ lastRun: run('b') }), { tab: 'runs' }));
    await waitFor(() => expect(document.querySelectorAll('[data-automation-run]')).toHaveLength(2));
    runs = [run('c'), ...runs];
    view.rerender(details(job({ lastRun: run('c') }), { tab: 'runs' }));
    await waitFor(() => expect(document.querySelectorAll('[data-automation-run]')).toHaveLength(3));
  });

  it('opens a run’s conversation', async () => {
    const asked: unknown[] = [];
    (window as any).claude.automations.transcript = async (...args: unknown[]) => { asked.push(args.slice(0, 2)); return { ok: false, error: 'This run’s conversation wasn’t kept.' }; };
    render(details(job({ lastRun: run('b') }), { tab: 'runs' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Open conversation' }))[0]);
    expect(await screen.findByText(/wasn’t kept/)).toBeInTheDocument();
    expect(asked).toEqual([['one', 'a']]);
  });

  it('draws a step the run was cut off in as stopped, not still running', async () => {
    const ev = (type: string, data: unknown, i: number) => ({ type, sessionId: 'preview:a', uuid: `u${i}`, timestamp: i, data });
    (window as any).claude.automations.transcript = async () => ({ ok: true, cursor: null, hasMore: false, reconcileInterruptedToolIds: ['cut'],
      events: [ev('user-message', { text: 'do it' }, 1), ev('tool-use', { toolUseId: 'cut', toolName: 'Bash', toolInput: { command: 'date' } }, 2)] });
    // The step's card reads the chat store, as it does in the app.
    render(<ChatProvider>{details(job({ lastRun: run('b') }), { tab: 'runs' })}</ChatProvider>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Open conversation' }))[0]);
    expect(await screen.findByText(/Ran a command/)).toBeInTheDocument();
    expect(screen.queryByText(/Running a command/)).toBeNull();
  });

  // The "carry on" note after a restart is the app's, so it never draws as something the person typed.
  it('draws the carry-on note after a restart as a system line, not a message bubble', async () => {
    const ev = (data: unknown, i: number) => ({ type: 'user-message', sessionId: 'preview:a', uuid: `u${i}`, timestamp: i, data });
    (window as any).claude.automations.transcript = async () => ({ ok: true, cursor: null, hasMore: false,
      events: [ev({ text: 'do it' }, 1), ev({ text: 'This run was cut off when YouCoded was closed.', injected: 'automation-resume' }, 2)] });
    render(<ChatProvider>{details(job({ lastRun: run('b') }), { tab: 'runs' })}</ChatProvider>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Open conversation' }))[0]);
    expect(await screen.findByText('System message')).toBeInTheDocument();
    expect(document.querySelector('[data-injected="automation-resume"]')).toHaveTextContent('cut off');
  });

  // WHY: only a question that falls under one of the permissions can be remembered; elsewhere the button did
  // exactly what Allow does.
  it('offers "Allow from now on" only where there is a permission to change', () => {
    const waiting = { runId: 'r', action: 'Run a step again that may have already run', asked: 'Asked just now', until: 'It waits until you answer.' };
    const view = render(details(job({ waiting })));
    expect(screen.queryByRole('button', { name: 'Allow from now on' })).toBeNull();
    view.rerender(details(job({ waiting: { ...waiting, toolId: 't1' } })));
    expect(screen.getByRole('button', { name: 'Allow from now on' })).toBeInTheDocument();
  });

  it('names this computer once', () => {
    render(details(job({ devices: [{ id: 'here', name: 'This computer', here: true, runs: true }] })));
    expect(screen.getByText('This computer')).toBeInTheDocument();
    expect(screen.queryByText(/this one/)).toBeNull();
  });

  it('links to my own pages and projects', async () => {
    render(details(job()));
    fireEvent.click(screen.getByRole('button', { name: 'Link to a page or project' }));
    expect(await screen.findByRole('menuitem', { name: 'Budget' })).toBeInTheDocument();
    expect(await screen.findByRole('menuitem', { name: 'garden' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Recipe notes' })).toBeNull();
  });

  // Deleting "50" passes through "5", which is saved on the way; left empty, the box goes back to 50.
  it('puts back the limit it held when the box is left empty', () => {
    render(details(job({ limit: 50 })));
    const field = screen.getByLabelText('Monthly limit in dollars');
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: '5' } });
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(saved.at(-1)?.limit).toBe(50);
    expect(field).toHaveValue('50');
  });

  it('saves a time only once it is a time', () => {
    render(details(job()));
    const field = screen.getByLabelText('Time');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.change(field, { target: { value: '8' } });
    expect(saved).toHaveLength(0);
    expect(field).toHaveValue('8');
    fireEvent.change(field, { target: { value: '8:30' } });
    expect(saved.at(-1)?.start).toMatchObject({ at: '8:30' });
    fireEvent.change(field, { target: { value: '25:00' } });
    fireEvent.blur(field);
    expect(field).toHaveValue('8:30');
  });

  it('clearing the monthly limit does not set it to $0, and cents can be typed', () => {
    render(details(job()));
    const field = screen.getByLabelText('Monthly limit in dollars');
    fireEvent.change(field, { target: { value: '' } });
    expect(saved).toHaveLength(0);
    fireEvent.change(field, { target: { value: '2.' } });
    expect(field).toHaveValue('2.');
    fireEvent.change(field, { target: { value: '2.5' } });
    expect(saved.at(-1)?.limit).toBe(2.5);
  });

  it('keeps what is being typed when an older copy arrives mid-save', () => {
    let finish: () => void = () => {};
    (window as any).claude.automations.save = () => new Promise((r) => { finish = () => r([]); });
    const view = render(details(job()));
    fireEvent.change(screen.getByLabelText('Instruction'), { target: { value: 'Write it. And' } });
    view.rerender(details(job()));
    expect(screen.getByLabelText('Instruction')).toHaveValue('Write it. And');
    finish();
  });

  it('greys Run now with the reason at the monthly limit, and while its last run is still going', () => {
    const view = render(details(job({ usage: { dollars: 5, tokens: 1 } })));
    expect(screen.getByRole('button', { name: /Monthly limit reached/ })).toBeDisabled();
    // The newest line may be a "Skipped: still going" note, so the runner says whether one is going.
    // While one is going, Stop takes the place of a Run now that would do nothing.
    view.rerender(details(job({ going: true, lastRun: { ...run('a'), outcome: 'skipped' } })));
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Run now|Running/ })).toBeNull();
  });

  it('stops the run from the automation’s own window, and keeps Run now where runs may overlap', async () => {
    const stopped: string[] = [];
    (window as any).claude.automations.stop = async (id: string) => { stopped.push(id); return []; };
    render(details(job({ going: true, overlap: 'both' })));
    expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(stopped).toEqual([job().id]));
  });

  it('cannot create one with nothing to do', () => {
    render(details(job({ instruction: ' ' }), { isNew: true }));
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  it('says when an event cannot start it yet, and keeps a page’s own event', () => {
    const view = render(details(job({ start: { kind: 'event', event: 'An email arrives in Gmail' } })));
    expect(screen.getByText(/Not available yet/)).toBeInTheDocument();
    view.rerender(details(job({ start: { kind: 'event', event: 'bill-added' } })));
    expect(screen.queryByText(/Not available yet/)).toBeNull();
    expect(screen.getByText('bill-added')).toBeInTheDocument();
  });
});

// Faults found reading the branch: each of these failed before its fix.
describe('Automation details, when things go wrong', () => {
  const notices: string[] = [];
  const hear = (e: Event) => { notices.push((e as CustomEvent<{ message: string }>).detail.message); };
  beforeEach(() => { notices.length = 0; window.addEventListener('youcoded:notice', hear); });
  afterEach(() => { window.removeEventListener('youcoded:notice', hear); });
  const gone = async () => { throw new Error('computer not reachable'); };

  it('keeps "No limit" on runs per day while the button’s words are edited', () => {
    render(details(job({ start: { kind: 'button', label: 'Run' }, links: [], maxRunsPerDay: null })));
    fireEvent.change(screen.getByLabelText('Button text'), { target: { value: 'Run it' } });
    expect(saved.at(-1)?.maxRunsPerDay).toBeNull();
  });

  it('says so when a change cannot be saved', async () => {
    (window as any).claude.automations.save = gone;
    render(details(job()));
    fireEvent.change(screen.getByLabelText('Instruction'), { target: { value: 'Write more.' } });
    await waitFor(() => expect(notices).toEqual(['Couldn\'t save your change.']));
  });

  it('keeps a new automation open when Create fails', async () => {
    (window as any).claude.automations.save = gone;
    let closed = false;
    render(details(job(), { isNew: true, onClose: () => { closed = true; } }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(notices).toEqual(['Couldn\'t create the automation.']));
    expect(closed).toBe(false);
  });

  it('offers Try again when the runs cannot be read, instead of loading for ever', async () => {
    (window as any).claude.automations.runs = gone;
    render(details(job(), { tab: 'runs' }));
    await waitFor(() => expect(screen.getByText('Couldn\'t load the runs.')).toBeInTheDocument());
    (window as any).claude.automations.runs = async () => runs;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(document.querySelectorAll('[data-automation-run]')).toHaveLength(2));
  });

  it('keeps the runs already shown when a later read of them fails', async () => {
    const view = render(details(job({ lastRun: run('b') }), { tab: 'runs' }));
    await waitFor(() => expect(document.querySelectorAll('[data-automation-run]')).toHaveLength(2));
    let asked = false;
    (window as any).claude.automations.runs = async () => { asked = true; throw new Error('computer not reachable'); };
    view.rerender(details(job({ lastRun: run('c') }), { tab: 'runs' }));
    await waitFor(() => expect(asked).toBe(true));
    await act(async () => {});
    expect(document.querySelectorAll('[data-automation-run]')).toHaveLength(2);
    expect(screen.queryByText('Couldn\'t load the runs.')).toBeNull();
  });

  it('does not save a half-typed time for a missed run', () => {
    render(details(job({ late: 'later', lateAt: '18:00' })));
    fireEvent.click(screen.getByRole('button', { name: /Missed run/ }));
    fireEvent.change(screen.getByLabelText('Run at'), { target: { value: '2' } });
    expect(saved).toEqual([]);
  });

  it('puts no button inside another button in Advanced settings', () => {
    render(details(job()));
    fireEvent.click(screen.getByRole('button', { name: /Needs your OK/ }));
    expect(document.querySelector('button button')).toBeNull();
  });
});

describe('an automation card', () => {
  it('wraps a long name instead of cutting it off', async () => {
    (window as any).claude.automations.list = async () => [job({ name: 'A very long automation name that needs two lines' })];
    await refreshAutomations();
    render(<AutomationsView visible />);
    const name = await screen.findByText('A very long automation name that needs two lines');
    // styling-hook: jsdom has no layout; this class is what would cut the name off
    expect(name.className).not.toContain('truncate');
  });
});
