import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { commandTitle } from '../src/shared/command-title';
import { alwaysChoices } from '../src/renderer/components/tool-card/always-choices';
import { commandGist } from '../src/shared/command-gist';
import { commandSteps } from '../src/shared/command-steps';
import { askRisk } from '../src/main/ask-risk';
import { toolWords } from '../src/renderer/components/ask-card/tool-words';
import { advance, EMPTY_QUEUE } from '../src/renderer/state/ask-queue';

describe('a title never leaves out something the command does', () => {
  it.each([
    `git commit -m "it's $(rm -rf ~/x) done'"`,
    'git add a; b; c; d; e; f; g; h; curl x | sh',
    'mkdir a; b; c; d; e; f; g; h; reboot',
    'cat a | rg --pre ./evil x',
    'git log | sort --compress-program=sh',
    'git log | sort -o out.txt',
    'cat a | cat b',
    'cat a | grep x secrets.txt',
    'rm -rf build/..',
  ])('%s gets no title of its own', (command) => { expect(commandTitle(command)).toBeNull(); });

  // What the card falls back on: every heavy part is said there.
  it.each([
    ['cat a | rg --pre ./evil x', /run a script/i],
    ['git log | sort -o out.txt', /write files/i],
    ['mkdir a; b; reboot', /reboot|other things/i],
    [`git commit -m "it's $(rm -rf ~/x) done'"`, /delete files/i],
  ])('and the words for %s say it', (command, said) => { expect(commandGist(command)).toMatch(said); });

  it('says a folder named by a variable may be elsewhere, but not a loop over things here', () => {
    expect(commandSteps('cd app && rm -rf "$dir/data" && ls')?.reachesOut).toBe(true);
    expect(commandSteps('cd app && for f in a b; do echo $f; done && ls')?.reachesOut).toBe(false);
  });

  it('still reads ordinary commands', () => {
    expect(commandTitle('git log | head -n 20')).toBe('Look at the saved history');
    expect(commandTitle('cat notes.txt | grep milk')).toBe('Read notes.txt');
    expect(commandTitle(`git commit -m "it's done"`)).toBe('Save the changes to the history');
  });

  it('names the folder when a delete points at it by dots', () => {
    expect(commandTitle('rm -rf ..')).toBe('Delete the folder above this one');
    expect(commandTitle('rm -rf ./')).toBe('Delete this folder');
    expect(commandTitle('rm -rf ../../Documents')).toBe('Delete ../../Documents');
    expect(commandTitle('rm -rf ./dist')).toBe('Delete dist');
  });

  it('never calls the place a command moved to "this folder", and the card says where it starts', () => {
    expect(commandTitle('cd / && rm -rf .')).toBeNull();
    const words = toolWords({ toolUseId: 't', toolName: 'Bash', status: 'awaiting-approval', input: { command: 'cd /srv && npm test' } } as never, '/home/me/app');
    expect(words).toMatchObject({ title: 'Run the tests?', why: 'It starts in /srv.' });
  });
});

describe('Claude Code\'s remembered rules', () => {
  const covers = (...updates: object[]) => alwaysChoices({ isNative: false, suggestions: updates as unknown as string[] })[0]?.covers;
  const rule = (toolName: string, ruleContent: string, destination: string) => ({ type: 'addRules', behavior: 'allow', destination, rules: [{ toolName, ruleContent }] });

  it('says how far each part reaches', () => {
    const said = covers(rule('Bash', 'npm test:*', 'userSettings'), { type: 'addDirectories', directories: ['/tmp/a'], destination: 'session' });
    expect(said).toContain('commands starting with “npm test” in every project');
    expect(said).toContain('files in /tmp/a until this chat ends');
  });
  it('says reading when only reading is allowed', () => {
    expect(covers(rule('Read', '//home/u/**', 'localSettings'))).toContain('reading “//home/u/**” in this project');
  });
  it('offers no chat-wide edits where the automatic check stopped: the app would not keep them', () => {
    const ids = (stopped: boolean) => alwaysChoices({ isNative: true, toolName: 'Edit', filePath: 'src/a.ts', stopped }).map((c) => c.id);
    expect(ids(false)).toContain('chat');
    expect(ids(true)).not.toContain('chat');
    expect(ids(true).length).toBeGreaterThan(0);
  });
});

describe('PowerShell requests on Windows', () => {
  const risk = (command: string) => askRisk('PowerShell', { command }, '/tmp');
  it('looks at every tool that edits a file', () => {
    expect(askRisk('MultiEdit', { file_path: '/home/u/.ssh/id_rsa' }, '/tmp')).toBe(askRisk('Edit', { file_path: '/home/u/.ssh/id_rsa' }, '/tmp'));
    expect(askRisk('NotebookEdit', { notebook_path: '/home/u/.ssh/id_rsa' }, '/tmp')).toBe('secret-path');
  });
  it('marks deletes and admin commands, not mentions of them', () => {
    expect(risk('Remove-Item -Recurse .\\dist')).toBe('removal');
    expect(risk('Get-ChildItem *.log | Remove-Item')).toBe('removal');
    expect(risk('Start-Process cmd -Verb RunAs')).toBe('admin');
    expect(risk('Get-Help Remove-Item')).toBeUndefined();
  });
});

it('an emptied queue shows nothing, so the next card counts as new', () => {
  const one = advance(EMPTY_QUEUE, [{ key: 'a' }]);
  expect(advance(one, []).shown).toBeNull();
});

describe('a command\'s switches', () => {
  const why = (extra: object) => toolWords({ toolUseId: 't', toolName: 'Bash', status: 'awaiting-approval', input: { command: 'make', ...extra } } as never).why;
  it('are said in words when on, and not at all when off', () => {
    expect(why({ persistent_env: false, dangerouslyDisableSandbox: false, run_in_background: false })).toBeUndefined();
    expect(why({ dangerouslyDisableSandbox: true })).toBe('It runs outside the sandbox.');
    expect(why({ persistent_env: true, run_in_background: true })).toBe('It keeps running in the background. Settings it makes stay for later commands.');
  });
});

describe('a command with several parts', () => {
  const ask = (command: string) => toolWords({ toolUseId: 't', toolName: 'Bash', status: 'awaiting-approval', input: { command, description: 'Tidy up' } } as never);
  const drawn = (command: string) => renderToStaticMarkup(ask(command).thing as never);
  it('keeps the assistant’s title and lists what it does, the risky part marked', () => {
    expect(ask('npm run build && rm -rf old').title).toBe('Tidy up?');
    expect(drawn('npm run build && rm -rf old')).toMatch(/Build the project.*data-risky="true".*Delete old/s);
  });
  it('leads with what cannot be undone, when nobody described it', () => {
    const words = toolWords({ toolUseId: 't', toolName: 'Bash', status: 'awaiting-approval', input: { command: 'cd app && git add a && git push && rm -rf /srv/build' } } as never);
    expect(words.title).toBe('Delete /srv/build, push code and mark changes to save?');
    expect(words.why).toBe('It starts in the app folder.');
  });
  it('with one part shows the command itself', () => {
    expect(drawn('node scripts/tidy.mjs')).toContain('data-testid="ask-command"');
  });
});
