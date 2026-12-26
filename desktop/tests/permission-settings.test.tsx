// @vitest-environment jsdom
// Settings -> Permissions (PermissionsSection.tsx): explains the three modes, lists every remembered "Always allow"
// grouped by folder, and lets the person take each back. The folder rows are an OVERVIEW (collapsed on arrival, count
// on the band); the modes block is REFERENCE CONTENT, not a control (mode is per-conversation state set from the
// status-bar chip). The jsdom docblock is mandatory (vitest runs `node` by default); cleanup is explicit (`globals` off).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import PermissionsSection from '../src/renderer/components/PermissionsSection';
import { CROSS_PROJECT_SLUG } from '../src/shared/permission-types';
import { PERMISSIONS_EXPLAINER_SECTIONS } from '../src/renderer/components/permissions/permissions-explainer';

const list = vi.fn();
const remove = vi.fn();
const removeProject = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  (globalThis as any).window.claude = { permissions: { list, remove, removeProject } };
});
afterEach(() => { cleanup(); });

/** N distinct Bash grants: enough to trip the "Show all" cut. */
const commands = (n: number) => Array.from({ length: n }, (_, i) => ({ tool: 'Bash', pattern: `cmd-${i}`, action: 'allow' }));
const folder = (slug: string, cwd: string | undefined, rules: unknown[]) => ({ slug, cwd, rules });

/** Show the screen with one folder open (every folder starts collapsed). */
async function openFolder(name: RegExp | string) {
  const header = await screen.findByRole('button', { name });
  fireEvent.click(header);
  return header;
}
const revokeButton = () => screen.getByRole('button', { name: /^Revoke permission:/ });
const confirmButton = () => screen.getByRole('button', { name: /^Confirm revoking permission:/ });
const clickRevoke = () => { fireEvent.click(revokeButton()); fireEvent.click(confirmButton()); };
const clickRevokeAll = (label: string) => {
  fireEvent.click(screen.getByRole('button', { name: label }));
  fireEvent.click(screen.getByRole('button', { name: /^Confirm removing everything approved for/ }));
};

describe('the list of folders and what is allowed in each', () => {
  it('shows each folder as one collapsed band with its count; opening shows the rows; folder names are rows, never headings', async () => {
    list.mockResolvedValue([
      folder('-a', '/home/d/alpha', commands(9)),
      folder('-home-d-MyNotes', '/home/d/MyNotes', commands(3)),
      folder('-home-destin-notes', undefined, commands(3)), // path was never recorded
    ]);
    render(<PermissionsSection />);
    const header = await screen.findByRole('button', { name: /alpha/i });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.textContent).toContain('9');
    expect(screen.queryByText('cmd-0')).toBeNull();

    // A folder name is user data (kept in its true casing), so labels stay reserved for authored strings.
    expect(screen.queryByRole('heading', { name: /MyNotes|alpha|-home-destin-notes/i })).toBeNull();
    expect(screen.getByText('MyNotes')).toBeTruthy();
    expect(screen.getByRole('button', { name: /MyNotes/ }).textContent).toContain('/home/d/MyNotes');
    // A folder whose path was lost is named by its slug and never gets an invented path.
    const lost = screen.getByRole('button', { name: /-home-destin-notes/ });
    expect(lost.textContent).not.toMatch(/\/home\/destin/);
    expect(lost.textContent).toMatch(/recorded/i); // says the location was never recorded (key word, not the sentence)

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('cmd-0')).toBeTruthy();
  });

  it('is collapsed however small the list, and again on the next visit', async () => {
    list.mockResolvedValue([folder('-a', '/home/d/alpha', commands(3))]);
    render(<PermissionsSection />);
    const header = await openFolder(/alpha/i);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    cleanup();
    render(<PermissionsSection />);
    expect((await screen.findByRole('button', { name: /alpha/i })).getAttribute('aria-expanded')).toBe('false');
    expect(list).toHaveBeenCalledTimes(2); // every open of the screen re-reads (the dialog unmounts on close)
  });

  it('groups an open folder by kind, and draws no heading for an empty kind', async () => {
    list.mockResolvedValue([folder('-a', '/a', [
      { tool: 'Bash', pattern: 'git status', action: 'allow' },
      { tool: 'Write', pattern: 'src/a.ts', action: 'allow' },
      { tool: 'WebFetch', pattern: 'example.com', action: 'allow' },
      { tool: 'Read', pattern: 'notes.md', action: 'allow' },
    ])]);
    render(<PermissionsSection />);
    await screen.findByRole('button', { name: /^a/ });
    const h3 = () => screen.queryAllByRole('heading', { level: 3 }).length;
    const before = h3(); // other h3s exist on the page; count only what opening the folder adds
    await openFolder(/^a/);
    // Four kinds, four headings (kind headings are <h3>; the folder band is a <button>).
    expect(h3() - before).toBe(4);
    cleanup();
    list.mockResolvedValue([folder('-a', '/a', commands(2))]);
    render(<PermissionsSection />);
    await screen.findByRole('button', { name: /^a/ });
    const before1 = h3();
    await openFolder(/^a/);
    expect(h3() - before1).toBe(1);
  });

  it('cuts a long kind to five rows behind a "show all" button, but never hides just one row', async () => {
    list.mockResolvedValue([folder('-a', '/a', commands(8))]);
    render(<PermissionsSection />);
    await openFolder(/^a/);
    expect(screen.getByText('cmd-4')).toBeTruthy();
    expect(screen.queryByText('cmd-5')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /show all 8/i }));
    expect(screen.getByText('cmd-7')).toBeTruthy();

    cleanup();
    list.mockResolvedValue([folder('-a', '/a', commands(6))]); // one over the cut: hiding exactly one is worse than showing it
    render(<PermissionsSection />);
    await openFolder(/^a/);
    expect(screen.getByText('cmd-5')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /show all/i })).toBeNull();
  });

  it('tells two folders with the same name apart, and leaves a unique name alone', async () => {
    list.mockResolvedValue([
      folder('-home-d-youcoded-dev-youcoded', '/home/d/youcoded-dev/youcoded', commands(1)),
      folder('-home-d-youcoded-dev-worktrees-youcoded', '/home/d/youcoded-dev/worktrees/youcoded', commands(1)),
      folder('-home-d-notes', '/home/d/notes', commands(1)),
    ]);
    render(<PermissionsSection />);
    expect(await screen.findByText('youcoded-dev/youcoded')).toBeTruthy();
    expect(screen.getByText('worktrees/youcoded')).toBeTruthy();
    expect(screen.queryByText('youcoded')).toBeNull();
    expect(screen.getByText('notes')).toBeTruthy(); // already unique: not widened
  });

  it('puts "All projects" first, never shows its storage key or a "path lost" note, and routes its revokes with the reserved slug', async () => {
    const taskRule = { tool: 'Task', pattern: 'read-write:file:docs-writer@a1b2c3d4e5f6', action: 'allow', match: 'exact' };
    const otherTaskRule = { tool: 'Task', pattern: 'read-only:file:notes@0f1e2d3c4b5a', action: 'allow', match: 'exact' };
    list.mockResolvedValue([
      folder('-home-d-alpha', '/home/d/alpha', commands(2)),
      folder(CROSS_PROJECT_SLUG, undefined, [taskRule, otherTaskRule]), // arrives SECOND from the backend, must still read first
    ]);
    remove.mockResolvedValue(true);
    removeProject.mockResolvedValue(true);
    render(<PermissionsSection />);
    const headers = () => screen.getAllByRole('button', { expanded: false }).filter((b) => /alpha|All projects/.test(b.textContent ?? ''));
    await waitFor(() => expect(headers()).toHaveLength(2));
    expect(headers()[0].textContent).toContain('All projects');
    expect(headers()[1].textContent).toContain('alpha');
    expect(screen.queryByText(CROSS_PROJECT_SLUG)).toBeNull();
    expect(screen.queryByText(/wasn't recorded/i)).toBeNull(); // this card never had a path; nothing is missing

    fireEvent.click(headers()[0]);
    fireEvent.click(screen.getAllByRole('button', { name: /^Revoke permission:/ })[0]);
    fireEvent.click(confirmButton());
    await waitFor(() => expect(remove).toHaveBeenCalledWith(CROSS_PROJECT_SLUG, expect.objectContaining({ tool: 'Task', pattern: taskRule.pattern })));
    clickRevokeAll('Revoke all 2 permissions for All projects');
    await waitFor(() => expect(removeProject).toHaveBeenCalledWith(CROSS_PROJECT_SLUG));
  });

  it('shows an empty state (not an error) when nothing is granted, and the general error card when the list cannot be read', async () => {
    list.mockResolvedValue([]);
    render(<PermissionsSection />);
    expect(await screen.findByText(/nothing yet/i)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    list.mockRejectedValue(new Error('nope'));
    render(<PermissionsSection />);
    // <ErrorState mode="general">: never a hand-rolled card, never a guessed cause; two actions.
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Diagnose/ })).toBeTruthy();
  });
});

describe('what Antigravity chats may do', () => {
  const agy = (rules: unknown[]) => folder('agy', 'antigravity:0123456789abcdef:/home/d/alpha', rules);

  it('is listed apart from native chats, under the same folder\'s name, without the internal key', async () => {
    list.mockResolvedValue([folder('-a', '/home/d/alpha', commands(1)), agy(commands(2))]);
    render(<PermissionsSection />);
    fireEvent.click(await screen.findByRole('button', { name: /^alpha \(Antigravity\)/ }));
    expect(screen.getByRole('button', { name: /^alpha(?! \()/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain('0123456789abcdef');
  });

  it('marks a bare-shell answer as no longer used, and no other row', async () => {
    list.mockResolvedValue([agy([
      { tool: 'Bash', pattern: 'bash', action: 'allow', match: 'exact' }, { tool: 'Bash', pattern: 'npm test', action: 'allow', match: 'exact' },
    ])]);
    render(<PermissionsSection />);
    fireEvent.click(await screen.findByRole('button', { name: /^alpha \(Antigravity\)/ }));
    const rowOf = (subject: string) => screen.getByText(subject).closest('li') ?? screen.getByText(subject).parentElement!.parentElement!;
    expect(rowOf('bash').textContent).toMatch(/no longer used/i);
    expect(rowOf('npm test').textContent).not.toMatch(/no longer used/i);
  });

  it('is explained under Full auto and beside the look-only commands, only where Antigravity is set up', async () => {
    const fullAuto = async () => (await screen.findByText('Full auto')).closest('p')!.parentElement as HTMLElement;
    list.mockResolvedValue([]);
    (window as any).claude.antigravity = { status: vi.fn(async () => ({ state: 'signed-in' })) };
    render(<PermissionsSection />);
    const block = await fullAuto();
    await waitFor(() => expect(block.textContent).toContain('Antigravity'));
    // Once under Full auto and at least once more outside it.
    expect(document.body.textContent!.split('Antigravity').length).toBeGreaterThan(block.textContent!.split('Antigravity').length);
    expect(block.textContent).toMatch(/without asking/i); // what Full auto does there
    expect(document.body.textContent!.replace(block.textContent!, '')).toMatch(/own rules/i); // the list does not govern it
    cleanup();
    for (const antigravity of [undefined, { status: vi.fn(async () => ({ state: 'not-installed' })) }, { status: vi.fn(async () => ({ state: 'signed-out' })) }]) {
      (window as any).claude.antigravity = antigravity;
      const view = render(<PermissionsSection />);
      await fullAuto();
      await act(async () => { await Promise.resolve(); }); // settle: the status answer has arrived
      expect(document.body.textContent).not.toContain('Antigravity');
      view.unmount();
    }
  });
});

describe('how a single grant is described', () => {
  it('names a scoped push by its branch with no breadth note and no raw pattern; a tool-wide Bash grant and a pattern-less Write grant carry breadth notes', async () => {
    list.mockResolvedValue([folder('-p', '/p', [{ tool: 'Bash', pattern: 'git push*origin master', action: 'allow', match: 'glob' }])]);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    expect(screen.getByText(/master/)).toBeTruthy();
    expect(screen.queryByText(/every command/i)).toBeNull(); // a note on a narrow grant would teach people to ignore it
    expect(screen.queryByText(/git push\*/)).toBeNull(); // never a raw glob on a screen for people who have never seen one

    cleanup();
    list.mockResolvedValue([folder('-p', '/p', [{ tool: 'Bash', action: 'allow' }])]);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    expect(screen.getByText(/every command/i)).toBeTruthy();

    cleanup();
    list.mockResolvedValue([folder('-p', '/p', [{ tool: 'Write', action: 'allow' }])]);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    expect(screen.getByText(/every file/i)).toBeTruthy();
  });

  it('a row names its subject (the command, the website); a grant with no subject never reads "undefined"', async () => {
    list.mockResolvedValue([folder('-p', '/p', [
      { tool: 'Bash', pattern: 'git status', action: 'allow', match: 'exact' },
      { tool: 'WebFetch', pattern: 'example.com', action: 'allow' },
      { tool: 'Write', action: 'allow' }, // tool-wide: no subject at all
    ])]);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    const names = screen.getAllByRole('button', { name: /^Revoke permission:/ }).map((b) => b.getAttribute('aria-label')!);
    expect(names).toHaveLength(3);
    expect(names.some((n) => n.includes('git status'))).toBe(true);
    expect(names.some((n) => n.includes('example.com'))).toBe(true);
    for (const n of names) expect(n).not.toMatch(/undefined/);
    expect(new Set(names).size).toBe(3);
  });

  it('gives a helper\'s grant its own row, distinct from the identical root grant, and revokes the right one', async () => {
    const root = { tool: 'Bash', pattern: 'npm test*', action: 'allow' };
    const helper = { ...root, specialist: 'worker' };
    list.mockResolvedValue([folder('-p', '/p', [root, helper])]);
    remove.mockResolvedValue(true);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    const rows = screen.getAllByRole('button', { name: /^Revoke permission:/ });
    expect(rows).toHaveLength(2); // a React key collision would silently drop one
    const names = rows.map((r) => r.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(2);
    expect(names.some((n) => /worker/i.test(n!))).toBe(true);
    fireEvent.click(rows[names.findIndex((n) => /worker/i.test(n!))]);
    fireEvent.click(confirmButton());
    await waitFor(() => expect(remove).toHaveBeenCalledWith('-p', helper)); // specialist passed through
  });
});

describe('taking an approval back', () => {
  it('needs a confirm, then removes by SLUG (a path cannot be rebuilt from a slug), then re-reads', async () => {
    const rule = { tool: 'Bash', pattern: 'git push origin main', action: 'allow' };
    list.mockResolvedValue([folder('-home-d-proj', '/home/d/proj', [rule])]);
    remove.mockResolvedValue(true);
    render(<PermissionsSection />);
    await openFolder(/proj/);
    expect(list).toHaveBeenCalledTimes(1);

    fireEvent.click(revokeButton());
    expect(remove).not.toHaveBeenCalled(); // a single-click revoke would be a regression
    fireEvent.click(confirmButton());
    await waitFor(() => expect(remove).toHaveBeenCalledWith('-home-d-proj', rule));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('Escape cancels the confirm and returns the row to rest', async () => {
    list.mockResolvedValue([folder('-p', '/p', [{ tool: 'Bash', pattern: 'ls', action: 'allow' }])]);
    render(<EscCloseProvider><PermissionsSection /></EscCloseProvider>);
    await openFolder(/^p/);
    fireEvent.click(revokeButton());
    fireEvent.keyDown(confirmButton(), { key: 'Escape' });
    expect(screen.queryByRole('button', { name: /^Confirm revoking permission:/ })).toBeNull();
    expect(revokeButton()).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps the row, says so, and does not re-read when the backend reports nothing matched', async () => {
    list.mockResolvedValue([folder('-p', '/p', [{ tool: 'Bash', pattern: 'ls', action: 'allow' }])]);
    remove.mockResolvedValue(false); // stale list: the rule was already gone
    render(<PermissionsSection />);
    await openFolder(/^p/);
    clickRevoke();
    await waitFor(() => expect(screen.getByText(/couldn't be found/i)).toBeTruthy());
    expect(screen.getByText('ls')).toBeTruthy(); // reporting success would teach people to trust a list that lied
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('the per-folder "revoke all" is confirm-gated, re-reads on success, keeps the folder on a miss, and is absent for a single approval', async () => {
    list.mockResolvedValue([folder('-p', '/p', commands(3))]);
    removeProject.mockResolvedValue(true);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke all 3 permissions for p' }));
    expect(removeProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Confirm removing everything approved for/ }));
    await waitFor(() => expect(removeProject).toHaveBeenCalledWith('-p'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    cleanup();
    list.mockClear();
    list.mockResolvedValue([folder('-p', '/p', commands(2))]);
    removeProject.mockResolvedValue(false);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    clickRevokeAll('Revoke all 2 permissions for p');
    await waitFor(() => expect(screen.getByText(/couldn't be found/i)).toBeTruthy());
    expect(screen.getByText('cmd-0')).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(1);

    cleanup();
    list.mockResolvedValue([folder('-p', '/p', commands(1))]); // "Revoke all 1" would be the row's own button wearing a scarier label
    render(<PermissionsSection />);
    await openFolder(/^p/);
    expect(screen.getByText('cmd-0')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /revoke all/i })).toBeNull();
  });
});

describe('the explanations on this screen', () => {
  // A control that sets nothing is a lie in the shape of a control. Asserted structurally so a FOURTH rejected shape fails too.
  const INTERACTIVE = ['button', 'input', 'select', 'textarea', 'a[href]', '[role="button"]', '[role="radio"]', '[role="radiogroup"]', '[role="tab"]',
    '[role="switch"]', '[role="checkbox"]', '[role="menuitem"]', '[onclick]', '[tabindex]'].join(', ');
  const modesBlock = () => screen.getByRole('heading', { name: 'Permission modes' }).parentElement as HTMLElement;

  it('the modes block is reference content: a backup warning first, no interactive element, and the always-asks list hangs off Full auto only', async () => {
    list.mockResolvedValue([folder('-p', '/p', commands(3))]);
    render(<PermissionsSection />);
    await openFolder(/^p/);
    expect(screen.getAllByRole('button').length).toBeGreaterThan(1); // the page really has buttons, so zero below is not vacuous
    const block = modesBlock();
    const text = block.textContent ?? '';
    for (const mode of ['Ask first', 'Auto edit', 'Full auto']) expect(text).toContain(mode);
    // The warning is found by its key word (not its sentence) and must sit before the first mode.
    expect(text.search(/backup/i)).toBeGreaterThanOrEqual(0);
    expect(text.search(/backup/i)).toBeLessThan(text.indexOf('Ask first'));

    const found = [...block.querySelectorAll(INTERACTIVE)].map((el) => `${el.tagName.toLowerCase()}${el.getAttribute('role') ? `[role=${el.getAttribute('role')}]` : ''}`);
    expect(found, 'The permission modes are reference content: a control here would set nothing.').toEqual([]);

    // Ask first and Auto edit already stop before every command, so the list is only an exception under Full auto.
    const defOf = (label: string) => screen.getByText(label).closest('p')!.parentElement as HTMLElement;
    expect(defOf('Full auto').querySelectorAll('li')).toHaveLength(4);
    for (const label of ['Ask first', 'Auto edit']) expect(defOf(label).querySelectorAll('li'), label).toHaveLength(0);
  });

  it('the (i) explainer does not claim every approval is folder-scoped, and names helpers as the every-folder exception', () => {
    const text = (PERMISSIONS_EXPLAINER_SECTIONS.find((s) => s.heading === "Approvals you've already given")?.paragraphs ?? []).join(' ');
    expect(text).not.toMatch(/\bEvery approval\b/i);
    expect(text).toMatch(/\bMost approvals\b/i);
    for (const fact of [/exception/i, /specialists/i, /every folder/i]) expect(text).toMatch(fact);
    expect(text).toContain('All projects'); // the heading the list itself uses
  });
});
