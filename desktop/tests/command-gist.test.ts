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

  it('says a script runs when a command is hidden inside another', () => {
    expect(commandGist('echo "$(rm -rf dist)"')).toBe('Run a script');
    expect(commandGist('cat `ls`')).toBe('Run a script');
  });
});
