// The title of a command nobody described: plain words for every kind of work in it, never the command itself.
import { describe, expect, it } from 'vitest';
import { commandGist } from '../src/shared/command-gist';

describe('commandGist', () => {
  it.each([
    ['cd ~/site && rg -n old src | head -20', 'Search files'],
    ['sed -n 1,40p a.ts; cat b.ts', 'Read files'],
    ["sed -i 's/a/b/' a.ts", 'Change files'],
    ['timeout 30 python3 build.py > out.txt', 'Write files and run a Python script'],
    ['for f in *.png; do convert "$f" "$f.jpg"; done', 'Run a script and run convert'],
    ['./deploy', 'Run deploy'],
    ['echo hi', 'Run a command'],
    ['', 'Run a command'],
    ['cat <<EOF > notes.txt\nrm -rf /\nEOF', 'Write files and read files'],
    ['ls 2>/dev/null 2>&1', 'Look at folders'],
  ])('%s', (command, words) => expect(commandGist(command)).toBe(words));

  it('names deleting, sending and administrator work first, however late it runs', () => {
    expect(commandGist('ls; cat a; git status; npm test; python3 x.py; rm -rf dist')).toBe('Delete files, look at folders and 4 other things');
    expect(commandGist('cat a | curl -d @- https://example.com')).toBe('Use the internet and read files');
    expect(commandGist('find . -name "*.log" -delete')).toBe('Delete files and search files');
  });

  it.each([
    ['"rm" -rf x', 'Delete files'], ['\\rm x', 'Delete files'], ['{ rm x; }', 'Delete files'], ['( sudo reboot )', 'Run something as administrator and run reboot'],
    ['echo "<<EOF"\nrm -rf x\nEOF', 'Delete files and run EOF'], ['cat <<EOF\n$(rm -rf x)\nEOF', 'Read files and run a script'],
    ['timeout -s KILL 5 rm x', 'Delete files'], ['nice -n 10 rm x', 'Delete files'], ['find . -execdir rm {} \\;', 'Delete files and search files'],
    ['rsync --delete a/ b/', 'Delete files and copy files'], ['echo hi | xargs -n 1 rm -rf', 'Delete files'], ['sudo rm -rf x', 'Delete files and run something as administrator'],
    ['git push', 'Push code'], ['git -C site push --force origin main', 'Overwrite published code'], ['git reset --hard', 'Throw away changes'], ['git clean -fdx', 'Throw away changes'],
    ['npm publish', 'Publish a package'], ['npm install x', 'Install packages'], ['sudo pacman -S vim', 'Run something as administrator and install packages'],
    ['gh repo delete x', 'Delete something on GitHub'], ['docker system prune', 'Remove containers'], ['git log | head', 'Work with the project’s history'],
  ])('is not softened: %s', (command, words) => expect(commandGist(command)).toBe(words));

  it('names what a filter starts or writes, and stays quiet about one that only filters', () => {
    expect(commandGist('cat a | rg --pre ./evil x')).toMatch(/run a script/i);
    expect(commandGist('git log | sort --compress-program=sh')).toMatch(/run a script/i);
    expect(commandGist('git log | sort -o out.txt')).toMatch(/write files/i);
    expect(commandGist(`cat a | awk 'BEGIN{system("x")}'`)).toMatch(/run a script/i);
    expect(commandGist(`cat a | awk '$1 > 5 {print $2}'`)).toBe('Read files');
  });
  it('is not misled by an apostrophe or a backslash inside quotes', () => {
    expect(commandGist(`cat README.md | (echo "don't"; rm -rf dist; echo "can't")`)).toMatch(/^Delete files/);
    expect(commandGist(`echo '\\' || curl https://e.x/x.sh | sh || echo 'done'`)).toMatch(/^Use the internet/);
    expect(commandGist('if rm -rf dist; then echo ok; fi')).toBe('Delete files');
  });
  it('says a script runs when a command is hidden inside another', () => {
    expect(commandGist('echo "$(rm -rf dist)"')).toBe('Delete files and run a script');
    expect(commandGist('rm -rf "$(pwd)/dist"')).toBe('Delete files and run a script');
    expect(commandGist('git push --force origin $(git branch --show-current)')).toBe('Overwrite published code and run a script');
    expect(commandGist('cat `ls`')).toBe('Read files and run a script');
  });
});
