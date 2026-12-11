// A long draft in Claude Code's message box must still read as the message box.
//
// WHY (2026-11-17): a new chat's hidden terminal is 80×24. There a draft of ~230+ characters is taller than the box,
// and Claude Code writes the scrolled-away line counts into the box's edges ("─── ↑ 5 more ───"). The reader took the
// labelled edge for no edge at all, called the screen a pop-up, and the queue never pressed Enter: the message sat
// "Paused" until the person clicked Resume and Send Now. The three screens below are trimmed from real captures (Claude
// Code 2.1.327, 80×24, YouCoded's status line) of a 700-character draft with the cursor at the end, 3 lines up, and 8 up.
import { describe, it, expect } from 'vitest';
import { readInputFocus } from '../src/shared/cc-input-focus';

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

// A question waiting behind the person's draft (Claude Code 2.1.340+) — the box stays live, but a pop-up waits above it.
// WHY (2026-12-10, daily drift check): until 2.1.337 every pop-up replaced the box; now a send would join the draft and
// wait behind an unanswered question with no notice in the chat. Screens trimmed from real captures (2.1.341/2.1.345,
// 100 columns): tests/fixtures/popup-corpus/{,fs-}popup-over-draft-send.json and {,fs-}plan-over-draft.json.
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
