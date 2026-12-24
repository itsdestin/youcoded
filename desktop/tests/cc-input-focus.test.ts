// A long draft must still read as the message box. In an 80×24 terminal Claude Code writes scrolled-away
// line counts into the box edges ("─── ↑ 5 more ───"); read as no edge, the screen looks like a pop-up and
// the queue never presses Enter. Screens trimmed from real captures.
import { describe, it, expect } from 'vitest';
import { readInputFocus, messageBoxText } from '../src/shared/cc-input-focus';

const RULE = '─'.repeat(80);
const labelled = (label: string) => `─── ${label} ${'─'.repeat(80 - 5 - label.length)}`;
const header = [
  ' ▐▛███▛█   Claude Code v2.1.327',
  '▝▜██████▀  Opus 5.5 · Claude Ultra',
  ' ▝▝   ▝▝   ~/project',
  '', '', '', '',
  '                                                            ◐ medium · /effort',
];
const status = ['  New Session', '  Opus 5.5  |  Context Remaining: 100%', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
const screen = (...rows: string[]) => [...header, ...rows, ...status].join('\n');

describe('a draft taller than the message box', () => {
  it('cursor at the end: "↑ N more" on the top edge, the ❯ row scrolled away', () => {
    expect(readInputFocus(screen(
      labelled('↑ 7 more'),
      '  be. I want you to use any tools available to you, um including bash slash',
      '  command stuff, blender, whatever your preference might be. I want you to use',
      '  any tools available to you, um includ',
      RULE,
    )).kind).toBe('message-box');
  });

  it('cursor in the middle: both edges labelled', () => {
    expect(readInputFocus(screen(
      labelled('↑ 5 more'),
      '  preference might be. I want you to use any tools available to you, um',
      '  including bash slash command stuff, blender, whatever your preference might',
      '  be. I want you to use any tools available to you, um including bash slash',
      labelled('↓ 2 more'),
    )).kind).toBe('message-box');
  });

  it('cursor at the top: "↓ N more" on the bottom edge, the ❯ row visible', () => {
    expect(readInputFocus(screen(
      RULE,
      '❯ I want you to use any tools available to you, um including bash slash',
      '  command stuff, blender, whatever your preference might be. I want you to use',
      '  any tools available to you, um including bash slash command stuff, blender,',
      labelled('↓ 7 more'),
    )).kind).toBe('message-box');
  });

  it('both counts in one edge ("↑ N more · ↓ M more")', () => {
    expect(readInputFocus(screen(labelled('↑ 2 more · ↓ 3 more'), '  middle of the draft', RULE)).kind).toBe('message-box');
  });
});

// Claude Code writes a chat's name into the box's top edge once it has one (approving a plan names it).
describe('a named chat', () => {
  const named = (name: string) => `${'─'.repeat(70)} ${name} ─`;

  it('is still the message box', () => {
    expect(readInputFocus(screen(named('create-plan-txt-file'), '❯ ', RULE)).kind).toBe('message-box');
    expect(readInputFocus(screen(named('My tax notes'), '❯ half a draft', RULE)).kind).toBe('message-box');
  });

  it('gives up its draft to the reader of the box', () => {
    expect(messageBoxText(screen(named('create-plan-txt-file'), '❯ half a draft', RULE))).toBe('half a draft');
  });

  it('does not turn a titled rule with no input row under it into a box', () => {
    expect(readInputFocus(screen(named('Pick one'), '   1. Yes', RULE)).kind).toBe('popup');
  });
});

describe('look-alikes stay pop-ups', () => {
  it('a classic pop-up (one column-0 rule) whose list scrolls with an indented "↑ 3 more"', () => {
    expect(readInputFocus(screen(
      RULE,
      ' Select model',
      '   ↑ 3 more',
      ' ❯ 1. Opus',
      '   2. Sonnet',
      ' Enter to confirm · Esc to cancel',
    )).kind).toBe('popup');
  });

  it('a lone labelled rule with no box edge above it', () => {
    expect(readInputFocus(screen(' Some dialog body', labelled('↑ 3 more'), '  more dialog text')).kind).toBe('popup');
  });

  it('a plain top edge whose next row is not the input row, over a labelled bottom edge', () => {
    expect(readInputFocus(screen(RULE, ' Pick one', '   1. Yes', labelled('↓ 2 more'))).kind).toBe('popup');
  });
});

// From Claude Code 2.1.340 a pop-up can wait above a live box: a send would join the draft and queue behind
// the unanswered question with no notice. Screens: tests/fixtures/popup-corpus/*popup-over-draft-send.json
// and *plan-over-draft.json.
describe('a question waiting behind a draft', () => {
  const R = '─'.repeat(100);
  const DASH = '╌'.repeat(100);
  const box = (draft: string) => [R, `❯ ${draft}`, R, '  ⏸ manual mode on                                       ◐ medium · /effort'];
  const permission = (footer: string) => [
    '❯ go', '', '● Working on it', '', '● Bash(rm -rf ./tmp)', '  ⎿  Waiting…', '',
    R, ' Bash command', '', ' Remove tmp', DASH, ' rm -rf ./tmp', DASH,
    ' Do you want to proceed?', '   1. Yes', '   2. Yes, and always allow access to project from this project',
    '   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No', footer,
  ];

  it('"Send or clear your message to answer" over the live box is a pop-up, named by its heading', () => {
    const s = [...permission('  Send or clear your message to answer · ctrl+s to stash'), ...box('a draft typed while busy')].join('\n');
    expect(readInputFocus(s)).toEqual({ kind: 'popup', heading: 'Bash command' });
  });

  it('"You can answer in a moment" (the draft just sent, the question not yet holding the keyboard) is a pop-up', () => {
    const s = [...permission('  You can answer in a moment'), ...box('Press up to edit queued messages')].join('\n');
    expect(readInputFocus(s).kind).toBe('popup');
  });

  it('fullscreen plan approval hidden behind the draft is a pop-up', () => {
    const s = ['❯ plan it', "Claude has a question for you. It shows once you send or clear what you're typing.",
      '                                                                                ◐ medium · /effort',
      ...box('a draft typed while busy')].join('\n');
    expect(readInputFocus(s)).toEqual({ kind: 'popup', heading: '' });
  });

  it('a reply quoting the words right above the box leaves it live (no pop-up edge over them)', () => {
    for (const reply of [
      ['● The hint says: Send or clear your message to answer'],
      ['● The hint says: Send or clear your message to answer', '✻ Thinking…'],
      ['● It said that', '  you can answer in a moment'],
      ['● Claude has a question for you. It shows once you send or clear what you\'re typing.'],
    ]) expect(readInputFocus(['❯ go', ...reply, ...box('')].join('\n')).kind).toBe('message-box');
  });

  it('a hint wrapped onto two rows on a narrow terminal is still read', () => {
    const narrow = [...permission('  Send or clear your message to').slice(0, -1), '  Send or clear your message to', '  answer · ctrl+s to stash', ...box('draft')].join('\n');
    expect(readInputFocus(narrow).kind).toBe('popup');
    const plan = ['❯ plan it', 'Claude has a question for you. It shows once you send or clear what', "you're typing.", ...box('draft')].join('\n');
    expect(readInputFocus(plan).kind).toBe('popup');
  });

  it('the same words INSIDE the draft, or quoted far up the conversation, leave the box live', () => {
    const inDraft = ['❯ go', '● Done', ...box('Send or clear your message to answer')].join('\n');
    expect(readInputFocus(inDraft).kind).toBe('message-box');
    const quoted = ['● Claude Code now says "Send or clear your message to answer" over the box.', '', '● It also says',
      '  that you can answer in a moment.', '', '● Done.', '', '✻ Baked for 2s', ...box('')].join('\n');
    expect(readInputFocus(quoted).kind).toBe('message-box');
  });
});
