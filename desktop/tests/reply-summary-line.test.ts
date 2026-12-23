import { describe, expect, it } from 'vitest';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import type { ToolCallState } from '../src/shared/types';

let n = 0;
const tool = (toolName: string, input: Record<string, unknown>, extra: Partial<ToolCallState> = {}) => ({ toolUseId: `t${n++}`, toolName, input, status: 'complete', response: 'ok', ...extra }) as ToolCallState;
const run = (command: string, extra?: Partial<ToolCallState>) => tool('Bash', { command }, extra);
const edit = (file_path: string) => tool('Edit', { file_path });
const line = (...tools: ToolCallState[]) => buildToolGroupHeadline(tools);
const failed = { status: 'failed', response: undefined, error: 'Exit code 1' } as Partial<ToolCallState>;

describe('the one line over a reply’s steps', () => {
  it('names what came of it, on a long job too', () => {
    const edits = Array.from({ length: 14 }, (_, i) => edit(`/a${i}.ts`));
    const tests = Array.from({ length: 22 }, () => run('npm test 2>&1 | tail -5'));
    expect(line(run('git status'), tool('Read', { file_path: '/a' }), ...edits, edit('/a1.ts'), ...tests, run('ls'), run('git add a && git commit -m x && git push origin master'))).toBe('Edited 14 files, tested 22 times and pushed to master');
    expect(line(run('rg foo src'), tool('Read', { file_path: '/a' }), run('npm test'))).toBe('Searched the code and ran the tests');
  });
  it('says what it is doing now', () => {
    expect(line(...Array.from({ length: 60 }, () => run('ls')), run('cd app && npm test', { status: 'running' }))).toBe('Running the tests (+60 completed)');
  });
  it('never claims a result that did not come', () => {
    expect(line(edit('/a'), run('git push origin master', failed))).toBe('Edited a file and ran a command');
    expect(line(edit('/a'), run('git push origin master | tail -2', { response: '! [rejected] master -> master' }))).toBe('Edited a file and ran a command');
    expect(line(edit('/a'), run('git push --dry-run'))).toBe('Edited a file and ran a command');
    expect(line(edit('/a'), run('npm test && git push', failed))).toBe('Edited a file and ran the tests');
    expect(line(edit('/a'), run('git commit -m "then git push; npm test"'))).toBe('Edited a file and ran a command');
  });
  it('believes a push or install that could have failed quietly only when its output says so', () => {
    const after = (command: string, response: string) => line(edit('/a'), run(command, { response }));
    expect(after('git push origin master 2>&1 | tail -1', 'hint: See the note')).toBe('Edited a file and ran a command');
    expect(after('git push origin master 2>&1 | tail -1', '   1234567..89abcde  master -> master')).toBe('Edited a file and pushed to master');
    expect(after('false && git push; echo done', 'done')).toBe('Edited a file and ran a command');
    expect(after('git fetch && git rebase origin/master && git push 2>&1 | tail -1', '   1234567..89abcde  master -> origin/master\nhint: no')).toBe('Edited a file and ran a command');
    expect(after('false && git push; echo "skipped git push"', 'skipped git push')).toBe('Edited a file and ran a command');
    expect(after('false && git push; echo ok # git push', 'ok')).toBe('Edited a file and ran a command');
    expect(after('git push --dry origin master', 'ok')).toBe('Edited a file and ran a command');
    expect(after('npm install 2>&1 | tail -3', 'npm ERR! code E404')).toBe('Edited a file and ran a command');
    expect(after('npm install 2>&1 | tail -3', 'added 12 packages in 2s')).toBe('Edited a file and installed packages');
    expect(after('npm run build 2>&1 | tail -20', 'error TS2304')).toBe('Edited a file and ran the build');
  });
  it('does not call listing the tests running them', () => {
    for (const c of ['cargo test --no-run', 'vitest list', 'pytest --collect-only', 'npx playwright test --list']) expect(line(edit('/a'), run(c))).toBe('Edited a file and ran a command');
  });
  it('names a branch only when there is one short one', () => {
    expect(line(edit('/a'), run('git push -u origin HEAD:master'))).toBe('Edited a file and pushed to master');
    expect(line(edit('/a'), run('git push'))).toBe('Edited a file and pushed the code');
    for (const c of ['git push origin a && git push origin b', 'git push -o ci.skip origin', 'git push origin v1.2.0']) expect(line(edit('/a'), run(c))).toBe('Edited a file and pushed the code');
    expect(line(edit('/a'), run('git push -nv origin master'))).toBe('Edited a file and ran a command');
    expect(line(edit('/a'), run('git push origin a'), run('git push origin b'))).toBe('Edited a file and pushed the code');
  });
});
