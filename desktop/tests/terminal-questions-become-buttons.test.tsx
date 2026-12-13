// @vitest-environment jsdom
// A question Claude Code draws in its terminal becomes a card with buttons: first the parser that reads a recorded
// screen, then the detector that decides WHEN a card is shown, dismissed, re-issued or reported as unreadable.
import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  callbacks: [] as Array<(sid: string) => void>,
  screen: { text: '' },
  sessions: new Map<string, any>(),
  store: { getState: () => mocks.sessions, subscribeAll: () => () => {} },
}));

// WHY importActual: replaying a recorded capture (the held-message case) needs the real terminal registry; the
// detector's own reads of the screen stay faked, and the capture's replay terminals read their real buffer.
vi.mock('../src/renderer/hooks/terminal-registry', async (importActual) => {
  const actual = await importActual<typeof import('../src/renderer/hooks/terminal-registry')>();
  return {
    ...actual,
    onBufferReady: (cb: (sid: string) => void) => {
      mocks.callbacks.push(cb);
      return () => { const i = mocks.callbacks.indexOf(cb); if (i >= 0) mocks.callbacks.splice(i, 1); };
    },
    getVisibleScreenText: (id: string) => (id.startsWith('popup-bench-') ? actual.getVisibleScreenText(id) : mocks.screen.text),
  };
});
vi.mock('../src/renderer/state/chat-context', () => ({
  useChatDispatch: () => mocks.dispatch,
  useChatStore: () => mocks.store,
}));

import { usePromptDetector, UNSURE_SETTLE_MS } from '../src/renderer/hooks/usePromptDetector';
import { parseInkSelect, menuToButtons, HELD_MESSAGE_TITLE } from '../src/shared/ink-select-parser';
import { cardTitleFor, cardDescriptionFor } from '../src/shared/prompt-card-rules';
import { replay } from './popup-bench/bench-lib';
import { getUnreadableStartupDialog, promptShowMeansStarted } from '../src/renderer/state/startup-dialog-store';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES, ANDROID_LOCAL_CAPABILITIES } from '../src/shared/capabilities';

// ---- recorded terminal screens (the data) ------------------------------------------------------
const RULE = '─'.repeat(80);
const MESSAGE_BOX = `\n${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}`;
const RESUME_MENU = 'Resume Session\n\n1: as is\n  ❯ 2: from summary\n\npress enter to confirm';
// A numbered list in a REPLY: the message box is still under it, so it is not a pop-up and must never become a card.
const UNRECOGNIZED_MENU = `Pick a flavor\n\n ❯ 1. Vanilla\n   2. Chocolate${MESSAGE_BOX}`;
const NEW_DIALOG = [RULE, '  Something Claude Code has never asked before', '', '  Some body text explaining it.', '',
  '  ❯ Keep going', '    Stop here', '', '  Enter to confirm · Esc to cancel'].join('\n');
const TRUST_2_1_281 = [RULE, ' Accessing workspace:', '', ' /home/someone/project', '',
  " Claude Code'll be able to read, edit, and execute files here.", '', ' Security guide', '',
  ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel'].join('\n');
const MULTI_SELECT = [RULE, '  2 new MCP servers found in this project', '  Select any you wish to enable.', '',
  '  ❯ [✔] demo', '    [✔] other', '       Enable selected', ' Space to select · Esc to reject all'].join('\n');
const ODD_QUESTION = [RULE, '  Pick your favourite', '', '  ❯ Only one row here'].join('\n');
const PLAN_MENU = ['   Claude has written up a plan and is ready to execute. Would you like to proceed?',
  '   ❯ 1. Yes, auto-accept edits', '     2. Yes, manually approve edits', '     3. Tell Claude what to change',
  '        shift+tab to approve with this feedback'].join('\n');
const NO_MENU = 'plain output, no menu here';
const IDLE = '❯ \n? for shortcuts';

const WRAPPED_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'plan-menu', 'app-screen-cc-2.1.281-write-permission-80col.txt'), 'utf8');
const FULLSCREEN_EXPORT = ['▎ Auto mode is now Claude Code\'s default permission mode.', '▎ https://code.claude.com/docs/en/permission-modes',
  '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔ ◐ medium · /effort ▔',
  '   Export conversation', '   Select export method',
  '   ❯ 1. Copy to clipboard  Copy the conversation to your system clipboard',
  '     2. Save to file       Save the conversation to a file in the current directory', '   Esc to cancel'].join('\n');

interface Screen { why: string; screen: string; title?: string; options: string[]; selected?: number; numbers?: number[] }
const SCREENS: Screen[] = [
  { why: 'colon-numbered resume menu, cursor on 2', screen: `\nResume Session\n\n1: as is\n  ❯ 2: from summary\n\npress enter to confirm`,
    title: 'Resume Session', options: ['as is', 'from summary'], selected: 1 },
  { why: 'resume menu with a description block above', screen: 'Resume Session\nSession age: 45 minutes | Usage: 85% of limit\nTrade-off: Resume from summary will skip token-intensive context\n\n1: as is\n  ❯ 2: from summary\n\npress enter to confirm',
    options: ['as is', 'from summary'], selected: 1 },
  { why: 'cursor on the first option', screen: 'Resume Session\n  ❯ 1: as is\n    2: from summary', options: ['as is', 'from summary'], selected: 0 },
  { why: 'printed numbers kept', screen: 'Resuming from a summary\n\n ❯ 1. Resume from summary (recommended)\n   2. Resume full session as-is\n   3. Don\'t ask me again',
    options: ['Resume from summary (recommended)', 'Resume full session as-is', "Don't ask me again"], numbers: [1, 2, 3] },
  { why: 'a menu scrolled so its numbers start at 3', screen: 'Pick one:\n   3. third\n ❯ 4. fourth\n   5. fifth', options: ['third', 'fourth', 'fifth'], numbers: [3, 4, 5] },
  { why: 'conversation text that merely contains "trust" does not hijack a menu', screen: 'You should trust the test suite here rather than manual checks.\n\nContinue with this plan?\n ❯ 1. Yes, proceed\n   2. No, revise the plan\n\npress enter to confirm',
    title: 'Continue with this plan?', options: ['Yes, proceed', 'No, revise the plan'] },
  { why: 'model-safeguard prompt with "trust" nearby', screen: "I can't run that directly — I don't trust the input enough.\n\nThis model's safeguards flagged this message. This sometimes happens with\nsafe, normal conversations.\n\n ❯ 1. Switch to Opus 4.8 and continue\n   2. Edit prompt and retry with Fable 5",
    title: 'Message Flagged', options: ['Switch to Opus 4.8 and continue', 'Edit prompt and retry with Fable 5'] },
  { why: 'old folder-trust prompt', screen: 'Do you want to work in this folder?\n\nC:\\Users\\someone\\project\n\nImportant: Only use Claude Code with files you trust. Accessing untrusted\nfiles may pose security risks.\n\n ❯ 1. Yes, I trust this folder\n   2. No, continue without these permissions\n   3. No, exit',
    title: 'Trust This Folder?', options: ['Yes, I trust this folder', 'No, continue without these permissions', 'No, exit'] },
  { why: 'new "Accessing workspace" folder-trust dialog', screen: "Accessing workspace:\n\n/home/destin\n\nQuick safety check: Is this a project you created or one you trust? (Like your own code, a\nwell-known open source project, or work from your team). If not, take a moment to review\nwhat's in this folder first.\n\nClaude Code'll be able to read, edit, and execute files here.\n\nSecurity guide\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n\nEnter to confirm · Esc to cancel",
    title: 'Trust This Folder?', options: ['Yes, I trust this folder', 'No, exit'] },
  { why: 'folder-trust dialog whose long body pushes the safety text out of the lookback', screen: "Accessing workspace:\n\n/home/destin/some/project\n\nQuick safety check: Is this a project you created or one you trust? (Like your own code, a\nwell-known open source project, or work from your team). If not, take a moment to review\nwhat's in this folder first.\n\nClaude Code'll be able to read, edit, and execute files here.\n\nThis folder pre-approves 7 tool permissions\n\nThis folder adds 2 directories to the workspace in .claude/settings.json\n\nThese will apply without asking. Only proceed if you trust this configuration.\n\nSecurity guide\n\n ❯ 1. Yes, I trust this folder\n   2. No, continue without these permissions\n   3. No, exit",
    title: 'Trust This Folder?', options: ['Yes, I trust this folder', 'No, continue without these permissions', 'No, exit'] },
  { why: 'the external-CLAUDE.md-imports dialog is NOT the trust prompt', screen: "Allow external CLAUDE.md file imports?\n\nThis project's CLAUDE.md imports files outside the current working directory. Never allow\nthis for third-party repositories.\n\nExternal imports:\n  ~/shared/standards.md\n\nImportant: Only use Claude Code with files you trust. Accessing untrusted files may pose\nsecurity risks\n\n ❯ 1. Yes, allow external imports\n   2. No, disable external imports",
    title: 'Allow External Imports?', options: ['Yes, allow external imports', 'No, disable external imports'] },
  { why: 'dark-mode talk in conversation does not become the theme select', screen: 'I switched the app to dark mode as you asked. What next?\n\nPick a follow-up:\n ❯ 1. Adjust the accent color\n   2. Leave it as is',
    title: 'Pick a follow-up', options: ['Adjust the accent color', 'Leave it as is'] },
  { why: 'the real theme select', screen: 'Choose the text style that looks best with your terminal\n\n ❯ 1. Light mode\n   2. Dark mode\n   3. Dark mode (colorblind-friendly)',
    title: 'Choose a Theme', options: ['Light mode', 'Dark mode', 'Dark mode (colorblind-friendly)'] },
  { why: 'the login select', screen: 'Select login method:\n\n ❯ 1. Claude account with subscription\n   2. Anthropic Console account',
    title: 'Select Login Method', options: ['Claude account with subscription', 'Anthropic Console account'] },
  { why: 'a heading above the box beats a theme phrase in conversation above it', screen: ['I switched the app to dark mode as you asked — the text style that looks best is up to you.',
    '─'.repeat(45), 'Continue?', ' ❯ 1. Yes', '   2. No'].join('\n'), title: 'Continue?', options: ['Yes', 'No'] },
  // Real 80-column screen: option 2 wraps onto a second line; before the join the menu lost "No".
  { why: 'recorded screen with a wrapped option', screen: WRAPPED_FIXTURE,
    options: ['Yes', 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', 'No'], numbers: [1, 2, 3] },
  { why: 'a wrapped option ABOVE the cursor', screen: ' Do you want to proceed?\n   1. Yes, and do the long thing that wraps onto\n      a second line\n ❯ 2. No',
    options: ['Yes, and do the long thing that wraps onto a second line', 'No'], selected: 1 },
  { why: 'fullscreen renderer menu, indented and topped by a labelled edge', screen: FULLSCREEN_EXPORT,
    options: ['Copy to clipboard', 'Save to file'], numbers: [1, 2] },
];

describe('reading a question off a recorded terminal screen', () => {
  it.each(SCREENS)('$why', ({ screen, title, options, selected, numbers }) => {
    const menu = parseInkSelect(screen)!;
    expect(menu).not.toBeNull();
    // The fullscreen rows carry a trailing explanation after two spaces; the label is what comes before it.
    expect(menu.options.map((o) => o.split('  ')[0])).toEqual(options);
    if (title) expect(menu.title).toBe(title);
    if (selected !== undefined) expect(menu.selectedIndex).toBe(selected);
    if (numbers) expect(menu.optionNumbers).toEqual(numbers);
    const buttons = menuToButtons(menu);
    expect(buttons.map((b) => b.label.split('  ')[0])).toEqual(options);
    // WHY: the digit CC printed is typed (it selects and submits in one byte); the screen's own number, not the position.
    if (numbers) {
      expect(buttons.map((b) => b.input)).toEqual(numbers.map(String));
      expect(buttons.every((b) => b.submitInput === undefined)).toBe(true);
    }
  });

  it('fullscreen menus read the heading from under the edge, never from the conversation above it', () => {
    const menu = parseInkSelect(FULLSCREEN_EXPORT)!;
    expect(menu.dialog).toBe(true);
    expect(menu.heading).toBe('Export conversation');
    expect(menu.title).not.toMatch(/auto mode/i);
  });

  // WHY: arrows in a write that ends with Enter are dropped by Claude Code, so such a button answers the wrong option
  // (clicking "No, exit" once trusted the folder). The buttons must therefore never mix them.
  it('never puts arrow keys and a carriage return in the same write, and does not depend on the cursor', () => {
    const handBuilt = { id: 'x', title: 'x', options: ['a', 'b', 'c'], selectedIndex: 2 };
    const menus = [parseInkSelect(' ❯ 1. Yes, I trust this folder\n   2. No, exit')!, parseInkSelect('Pick one:\n ❯ 1. a\n   2. b\n   3. c\n   4. d')!, handBuilt];
    for (const menu of menus) {
      for (const b of menuToButtons(menu)) {
        const hasArrow = b.input.includes('\u001b[A') || b.input.includes('\u001b[B');
        expect(hasArrow && b.input.includes('\r')).toBe(false);
        expect(b.submitInput ?? '').not.toMatch(/\u001b/);
      }
    }
    // A menu with no printed numbers gets verified-navigation buttons (one shared signature), never a blind keystroke.
    const blind = menuToButtons(handBuilt);
    expect(blind.map((b) => b.pick?.index)).toEqual([0, 1, 2]);
    expect(new Set(blind.map((b) => b.pick?.signature)).size).toBe(1);
    expect(blind.every((b) => b.input === '' && b.submitInput === undefined)).toBe(true);
    const at = (cursor: number) => menuToButtons(parseInkSelect('Pick one:\n' + ['   1. a', '   2. b', '   3. c'].map((l, i) => (i === cursor ? l.replace('  ', ' ❯') : l)).join('\n'))!).map((b) => b.input);
    expect(at(0)).toEqual(at(2));
  });

  it('keeps the prompt body as the description and drops the replayed transcript above the box', () => {
    const menu = parseInkSelect([
      '● Shipped. feat/artifact-viewer is merged to master and pushed (dd85cdfd), and dev3 is fully shut down.', '',
      '✻ Cooked for 2m 25s', '  ⎿  SessionStart:resume hook error', '', '─'.repeat(68),
      '  This session is 17d 19h old and 415.6k tokens.', '',
      '  Resuming the full session will consume a substantial portion of your usage limits. We recommend',
      '  resuming from a summary.', '', '  ❯ 1. Resume from summary (recommended)', '    2. Resume full session as-is',
      "    3. Don't ask me again", '', '  Enter to confirm · Esc to cancel'].join('\n'))!;
    expect(menu.title).toBe('Resume Session');
    expect(menu.description).toContain('This session is 17d 19h old and 415.6k tokens.');
    expect(menu.description).toContain('We recommend resuming from a summary.');
    for (const leaked of ['Cooked for', 'artifact-viewer', 'hook error', 'Enter to confirm']) expect(menu.description).not.toContain(leaked);
  });

  // Claude Code holds a message from a session in another permission mode and asks with an unnumbered, footerless
  // dialog. Real capture (Claude Code 2.1.336, fake API): tests/fixtures/popup-corpus/held-peer-message.json.
  it('a message held from another session becomes a mid-session card titled for what it is, names its sender, shows the message, and is not offered while the message box is still on screen', async () => {
    vi.useRealTimers();   // the capture replays on real time; this file's shared setup fakes the clock
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'popup-corpus', 'held-peer-message.json'), 'utf8'));
    const seg = (await replay(fx)).find((s) => s.state === 'popup');
    if (!seg) throw new Error('capture has no popup stretch');
    const screen = seg.screen;
    const menu = parseInkSelect(screen)!;
    expect(menu.title).toBe(HELD_MESSAGE_TITLE);
    expect(cardTitleFor(menu, false, screen)).toEqual({ title: HELD_MESSAGE_TITLE, generic: false });
    const buttons = menuToButtons(menu);
    expect(buttons).toHaveLength(2);
    expect(buttons.every((b) => b.pick)).toBe(true);   // no printed numbers: verified-arrow navigation, never a blind keystroke
    // The description names the sender and shows the message, not the socket path or dashed rules.
    const text = cardDescriptionFor(menu, HELD_MESSAGE_TITLE)!;
    expect(text).toContain('youcoded-dev-d0');
    expect(text).toContain('Second line of the test body, so the preview has more than one line.');
    expect(text).not.toMatch(/uds:|cc-socks|╌/);
    // A reply quoting the dialog (message box already back on screen) gets no card.
    const quoted = `${screen}\n${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}`;
    const quotedMenu = parseInkSelect(quoted);
    expect(quotedMenu === null || cardTitleFor(quotedMenu, false, quoted) === null).toBe(true);
  });

  // Phone-width terminals: with blank rows a paragraph starts at each one; without them each paragraph keeps its own line.
  it('keeps the paragraphs of a narrow-terminal description', () => {
    const withBlanks = [ '─'.repeat(40), ' Accessing workspace:', '', ' /data/data/com.youcoded.app/files/home/Tr', ' ust test', '',
      ' Quick safety check: Is this a project you', ' created or one you trust?', '', ' Security guide', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel'].join('\n');
    expect(parseInkSelect(withBlanks)!.description).toBe('Accessing workspace:\n\n/data/data/com.youcoded.app/files/home/Tr ust test\n\nQuick safety check: Is this a project you created or one you trust?\n\nSecurity guide');
    const noBlanks = ['─'.repeat(50), ' Accessing workspace:', ' /data/data/com.youcoded.app/files/Projects/Trust', ' two', ' Quick safety check: Is this a project you',
      ' created or one you trust? (Like your own code, a', ' well-known open source project, or work from', ' your team). If not, take a moment to review', " what's in this folder first.",
      " Claude Code'll be able to read, edit, and", ' execute files here.', ' Security guide', ' ❯ No, exit', '   Yes, I trust this folder', ' Enter to confirm · Esc to cancel'].join('\n');
    expect(parseInkSelect(noBlanks)!.description).toBe(['Accessing workspace:', '/data/data/com.youcoded.app/files/Projects/Trust two',
      "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
      "Claude Code'll be able to read, edit, and execute files here.", 'Security guide'].join('\n'));
  });
});

// ---- the detector: when a card is shown, dismissed, re-issued or reported ------------------------------
// A host with no session record of its own (the old Android runtime shape) is the only one that draws cards from this screen.
const NO_RECORD_SCREEN = { ...ANDROID_LOCAL_CAPABILITIES, sessionRecord: false, terminalTransport: 'raw-bytes' as const };

function fireBuffer(sid = 's1') { act(() => { for (const cb of [...mocks.callbacks]) cb(sid); }); }
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const calls = (type: string) => mocks.dispatch.mock.calls.filter((c) => c[0].type === type).map((c) => c[0]);
const shows = () => calls('SHOW_PROMPT');
const dismissed = () => calls('DISMISS_PROMPT').map((c) => c.promptId);
const showScreen = (screen: string, ms = 400) => { mocks.screen.text = screen; fireBuffer(); advance(ms); };
const startup = () => renderHook(() => usePromptDetector({ isStarting: () => true }));
/** The person answers a card (or leaves it unanswered): the chat's timeline holds it as completed or not. */
function answer(card: any, completed: string | false = 'Yes, I trust this folder') {
  mocks.sessions.set('s1', { toolCalls: new Map(), activeTurnToolIds: [], timeline: [{ kind: 'prompt', prompt: { ...card, completed } }] });
}

beforeEach(() => {
  (window as any).claude = { capabilities: NO_RECORD_SCREEN };
  vi.useFakeTimers();
  mocks.dispatch.mockClear(); mocks.callbacks.length = 0; mocks.screen.text = ''; mocks.sessions.clear();
});
afterEach(() => { vi.useRealTimers(); });

describe('a setup question comes and goes in the terminal', () => {
  it('shows it after the debounce, then dismisses THAT card when a different menu or plain output replaces it', () => {
    for (const next of [UNRECOGNIZED_MENU, NO_MENU]) {
      mocks.dispatch.mockClear(); mocks.callbacks.length = 0;
      renderHook(() => usePromptDetector());
      showScreen(RESUME_MENU);
      const [card] = shows();
      expect(card.title).toBe('Resume Session');
      mocks.dispatch.mockClear();
      showScreen(next, 700);
      // WHY: dismissal targets whatever id is tracked now; an orphaned entry blocks every send forever.
      expect(dismissed()).toEqual([card.promptId]);
      expect(shows()).toEqual([]);
    }
  });

  it('shows nothing when the menu is replaced or gone before the debounce ends, even with no further redraw', () => {
    renderHook(() => usePromptDetector());
    showScreen(RESUME_MENU, 100);
    showScreen(UNRECOGNIZED_MENU, 1000);
    expect(shows()).toEqual([]);
    mocks.screen.text = RESUME_MENU; fireBuffer(); advance(100);
    // The menu leaves with an idle terminal: the show timer must re-check the screen and bail.
    mocks.screen.text = NO_MENU; advance(400);
    expect(shows()).toEqual([]);
  });

  it('dispatches nothing while streaming numbered lists churn', () => {
    renderHook(() => usePromptDetector());
    showScreen(UNRECOGNIZED_MENU, 0);
    showScreen(`Pick a size\n\n ❯ 1. Small\n   2. Large${MESSAGE_BOX}`, 1000);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});

describe('a kept permission card whose menu has left the terminal', () => {
  const resolved = () => calls('PERMISSION_CARD_RESOLVED');
  function keep(toolName = 'Bash', extra: Record<string, unknown> = { expired: true }) {
    const tool = { toolUseId: 'toolu_kept', toolName, status: 'awaiting-approval', input: {}, ...extra };
    mocks.sessions.set('s1', { toolCalls: new Map([[tool.toolUseId, tool]]), activeTurnToolIds: new Set([tool.toolUseId]) });
  }
  const NEUTRAL_MENU = 'Pick a flavor\n\n ❯ 1. Vanilla\n   2. Chocolate';

  it.each([
    ['a menu coming back resets the count', 'Bash', [NO_MENU, NEUTRAL_MENU, NO_MENU], false],
    ['one absent flush is not enough', 'Bash', [NO_MENU], false],
    ['two absent flushes settle it', 'Bash', [NO_MENU, NO_MENU], true],
    ['the plan menu counts as present', 'ExitPlanMode', [PLAN_MENU, PLAN_MENU, PLAN_MENU], false],
  ])('%s', (_why, tool, screens, settles) => {
    keep(tool);
    renderHook(() => usePromptDetector());
    for (const s of screens) { mocks.screen.text = s; fireBuffer(); }
    expect(resolved().map((c) => ({ ...c }))).toEqual(settles ? [{ type: 'PERMISSION_CARD_RESOLVED', sessionId: 's1', toolUseId: 'toolu_kept' }] : []);
  });

  it('a LIVE ask is never settled and silences setup cards; a kept one does not', () => {
    keep('Bash', {});
    renderHook(() => usePromptDetector());
    mocks.screen.text = NO_MENU; fireBuffer(); fireBuffer();
    showScreen(RESUME_MENU);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    keep();
    showScreen(RESUME_MENU);
    expect(shows()).toHaveLength(1);
  });
});

describe('while the session is starting', () => {
  it('turns the trust dialog into verified-navigation buttons starting on "No, exit"', () => {
    startup();
    showScreen(TRUST_2_1_281);
    const [show] = shows();
    expect(show.title).toBe('Trust This Folder?');
    expect(show.buttons.map((b: any) => b.label)).toEqual(['No, exit', 'Yes, I trust this folder']);
    expect(show.buttons.every((b: any) => b.pick && b.input === '')).toBe(true);
    expect(show.defaultIndex).toBe(0);
  });

  it('shows a dialog nobody taught it about under its own heading, but leaves it alone once started', () => {
    startup();
    showScreen(NEW_DIALOG);
    const [show] = shows();
    expect(show.title).toBe('Something Claude Code has never asked before');
    expect(show.buttons.map((b: any) => b.label)).toEqual(['Keep going', 'Stop here']);
    mocks.dispatch.mockClear();
    renderHook(() => usePromptDetector({ isStarting: () => false }));
    showScreen(NEW_DIALOG);
    // WHY: once started, permission menus belong to the hook cards.
    expect(shows()).toEqual([]);
  });

  it('never turns a numbered list in a reply into a card', () => {
    startup();
    showScreen(UNRECOGNIZED_MENU);
    expect(shows()).toEqual([]);
  });

  it('reports a dialog it cannot turn into buttons at once and clears it when it goes', () => {
    startup();
    mocks.screen.text = MULTI_SELECT; fireBuffer('s9');
    expect(getUnreadableStartupDialog('s9')).toEqual({ heading: '2 new MCP servers found in this project' });
    expect(shows()).toEqual([]);
    mocks.screen.text = IDLE; fireBuffer('s9');
    expect(getUnreadableStartupDialog('s9')).toBeNull();
  });

  it('reports a footerless question only after the screen has stood still, never while it changes', () => {
    startup();
    mocks.screen.text = ODD_QUESTION; fireBuffer('s2');
    expect(getUnreadableStartupDialog('s2')).toBeNull();
    advance(UNSURE_SETTLE_MS + 10);
    expect(getUnreadableStartupDialog('s2')).toEqual({ heading: 'Pick your favourite' });
    mocks.screen.text = IDLE; fireBuffer('s2');
    expect(getUnreadableStartupDialog('s2')).toBeNull();
    // A screen that keeps changing is never reported.
    mocks.screen.text = ODD_QUESTION; fireBuffer('s3');
    advance(UNSURE_SETTLE_MS - 200);
    mocks.screen.text = ODD_QUESTION + '\n  one more row drawn'; fireBuffer('s3');
    advance(400);
    expect(getUnreadableStartupDialog('s3')).toBeNull();
    mocks.screen.text = IDLE; fireBuffer('s3');
    advance(UNSURE_SETTLE_MS + 10);
    expect(getUnreadableStartupDialog('s3')).toBeNull();
  });

  it('only the explicit ready signal marks a session started, never a dialog card', () => {
    expect(promptShowMeansStarted('_session_ready')).toBe(true);
    expect(promptShowMeansStarted('menu_no_exit_yes_i_trus')).toBe(false);
    expect(promptShowMeansStarted('bypass_warning')).toBe(false);
  });

  it('keeps the card when one frame is unreadable mid-redraw (trust, garbled, trust)', () => {
    startup();
    showScreen(TRUST_2_1_281, 100);
    showScreen(TRUST_2_1_281.replace(' Enter to confirm · Esc to cancel', ''), 100);
    showScreen(TRUST_2_1_281);
    expect(shows().map((s) => s.title)).toHaveLength(1);
    expect(shows()[0].title).toBe('Trust This Folder?');
  });
});

describe('an identical question asked again after it was answered', () => {
  const showTrust = () => { showScreen(TRUST_2_1_281); return shows().at(-1); };

  it('gets a fresh card, once, under the same id on every device; the second answer ends it', () => {
    startup();
    const first = showTrust();
    answer(first); fireBuffer(); advance(1400);
    const second = shows().at(-1);
    expect(shows()).toHaveLength(2);
    expect(second.promptId).toBe(`${first.promptId}~1`);
    answer(second); fireBuffer(); advance(3000);
    expect(shows()).toHaveLength(2);
  });

  it.each([
    ['unanswered', () => { const first = showTrust(); answer(first, false); fireBuffer(); advance(3000); fireBuffer(); advance(3000); }],
    ['answered by a digit (nothing confirmed Claude Code redrew)', () => { showScreen(RESUME_MENU); answer(shows()[0], 'from summary'); fireBuffer(); advance(3000); }],
    ['whose dialog left promptly after the answer', () => { const first = showTrust(); answer(first); fireBuffer(); mocks.screen.text = IDLE; fireBuffer(); advance(2000); }],
    ['re-shown unanswered while the re-issue was pending', () => { const first = showTrust(); answer(first); fireBuffer(); answer(first, false); advance(1400); }],
  ])('is never re-issued when the card is %s', (_why, act_) => {
    startup();
    act_();
    expect(shows()).toHaveLength(1);
  });

  it('is not duplicated when a different menu came between (A answered, B, A again)', () => {
    startup();
    const first = showTrust();
    answer(first); fireBuffer(); advance(200);
    showScreen(NEW_DIALOG, 500);
    showScreen(TRUST_2_1_281, 1500);
    expect(shows().map((s) => s.promptId).filter((id) => id.endsWith('~1'))).toEqual([]);
  });

  it.each([['its dialog leaves the screen', IDLE], ['a different menu replaces it', NEW_DIALOG]])('dismisses the re-issued card when %s', (_why, next) => {
    startup();
    const first = showTrust();
    answer(first); fireBuffer(); advance(1400);
    mocks.screen.text = next; fireBuffer(); advance(700);
    expect(dismissed()).toContain(`${first.promptId}~1`);
  });
});

describe('which screen draws the card', () => {
  const seeMenu = () => { mocks.screen.text = RESUME_MENU; renderHook(() => usePromptDetector()); fireBuffer(); advance(400); };

  it('a computer window and a phone draw none themselves, and a screen cannot report one', () => {
    const report = vi.fn(); const send = vi.fn();
    (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, session: { reportPrompt: report } };
    seeMenu();
    (window as any).claude = { capabilities: { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true }, session: { sendInput: send } };
    seeMenu();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('a host with no record of its own still draws the card itself', () => {
    (window as any).claude = { capabilities: NO_RECORD_SCREEN };
    seeMenu();
    expect(shows()).toHaveLength(1);
  });
});
