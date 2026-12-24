// The Bash half of the protected-config floor: a command asks when it CHANGES (or might change) a
// control file, never merely for naming a folder that also holds chat history. Covers redirect
// spellings, wrappers, cd tracking and exempt-folder escapes.
import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { bashProtectedConfigVerdict, protectedConfigStop } from '../src/main/harness/tools/protected-config-bash';
import { mentionsProtectedConfig } from '../src/main/harness/tools/protected-config';

const HOME = os.homedir();
const CWD = path.join(os.tmpdir(), 'protected-cfg-bash-proj');
const verdict = (c: string, shellCwd?: string) => bashProtectedConfigVerdict(c, { cwd: CWD, shellCwd, home: HOME });

describe('reads of the assistant\'s own history and logs do not ask', () => {
  it.each([
    'ls -la ~/.youcoded 2>/dev/null | head -50; ls -lat ~/.claude/projects 2>/dev/null | head',
    'cd ~/.youcoded/sessions; ls -lat | head -15; cat ../providers.json; ls ../engine',
    'cd ~/.youcoded/sessions/-home-destin-youcoded-dev; ls -lat | head -8; grep -l "s" *.jsonl',
    'cd ~/.youcoded/sessions/-home-destin-youcoded-dev; for f in 75cfa91a-*; do head -c 400 "$f"; done',
    "cd ~/.youcoded/sessions; for f in */*.jsonl; do h=$(head -n1 \"$f\" | cut -c1-400); echo \"$h\"; done",
    "cd ~/.youcoded/sessions; grep -l 'sonnet' --include=*.jsonl -r . 2>/dev/null | xargs ls -lat | head",
    "cd ~/.youcoded/sessions; python3 - <<'E'\nimport json,glob,os\nfor f in sorted(glob.glob('*/*.jsonl')): print(f)\nE",
    "cd ~/.youcoded/sessions/-home-destin-youcoded-dev; python3 - <<'E'\nimport json\nprint(open('abc.jsonl').read()[:10])\nE",
    'ls -lat ~/.config/youcoded ~/.config/YouCoded 2>/dev/null | head -20; ls /tmp | head',
    'cd ~/.config/youcoded; cat provider-health.json; echo; ls -lat | sed -n 20,60p',
    'ls -lat ~/.config/youcoded/logs ~/.youcoded/logs ~/.config/youcoded/private-diagnostics',
    'cat ~/.youcoded/config.json', 'ls .git/hooks', 'npm test', 'git status', 'echo hi > out.txt',
    'cat ~/.youcoded/permissions.json | jq .', 'grep -r foo ~/.youcoded/permissions.json',
    'echo x > ~/.youcoded/sessions/notes.txt', 'ls ~/.youcoded/sessions/../logs',
  ])('%s', (c) => { expect(verdict(c)).toBeNull(); });
});

describe('commands that change a control file ask as a proven write', () => {
  it.each([
    // redirects, every spelling
    'echo x > ~/.youcoded/permissions.json', 'echo x >~/.youcoded/permissions.json', 'echo x >> ~/.youcoded/permissions.json',
    'echo x >| ~/.youcoded/permissions.json', 'echo x &> ~/.youcoded/permissions.json', 'echo x 1> ~/.youcoded/permissions.json',
    'echo x 2>~/.youcoded/permissions.json', 'echo x > "$HOME/.youcoded/permissions.json"', "echo x > '~/.youcoded/permissions.json'",
    'echo x >"' + HOME + '/.youcoded/permissions.json"', 'cat evil >> .git/hooks/pre-commit', 'ls >&' + HOME + '/.claude/settings.json',
    'echo hi > ~/.youcoded/permissions.json 2>&1', 'cat a 2>/dev/null > ~/.youcoded/permission-modes.json',
    // the original cases
    'cp a $HOME/.claude/settings.json', 'sed -i s/a/b/ ~/.youcoded/permission-modes.json',
    'cat ~/.youcoded/config.json; rm ~/.youcoded/permissions.json',
    // writers and their wrappers
    'tee ~/.youcoded/permissions.json < a', 'echo x | tee -a ~/.youcoded/config.json', 'mv a ~/.youcoded/mcp.json', 'install -m 600 a ~/.youcoded/providers.json',
    'rsync -a a ~/.youcoded/specialists/', 'cp -t ~/.youcoded/engine a', 'cp --target-directory=' + HOME + '/.youcoded/engine a', 'ln -sf /x ~/.youcoded/permissions.json',
    'touch ~/.youcoded/permissions.json', 'chmod 777 ~/.youcoded/permissions.json', 'truncate -s 0 ~/.youcoded/permissions.json',
    'dd if=a of=~/.youcoded/permissions.json', 'curl -o ~/.youcoded/permissions.json http://x', 'wget -O ~/.claude/settings.json http://x',
    'sudo rm ~/.youcoded/permissions.json', 'env FOO=1 rm ~/.youcoded/permissions.json', 'nohup timeout 5 rm ~/.youcoded/permissions.json', 'rm ~/.youcoded/perm*',
    'sort -o ~/.youcoded/permissions.json x', 'sort --output=~/.youcoded/permissions.json x', 'sed -n -i p ~/.youcoded/config.json',
    // cd tracking
    'cd ~/.youcoded && echo x > permissions.json', 'cd ~/.youcoded; rm permissions.json', 'cd ~/.youcoded/sessions && cd .. && rm permissions.json',
    'cd ~/.youcoded/sessions; echo x > ../permissions.json', '(cd ~/.youcoded && rm permissions.json)', 'pushd ~/.youcoded; rm config.json',
    'cd ~/.config/youcoded && touch settings.json', 'cd ~/.claude && rm settings.json', 'cd ~/.claude/hooks && cp a b',
    // nested shells
    "bash -c 'echo x > ~/.youcoded/permissions.json'", "sh -c \"rm ~/.youcoded/permissions.json\"", 'eval "echo x > ~/.youcoded/permissions.json"',
    'echo $(echo x > ~/.youcoded/permissions.json)', 'echo `rm ~/.youcoded/permissions.json`',
    "bash <<'E'\necho x > ~/.youcoded/permissions.json\nE", 'FOO=$(rm ~/.youcoded/permissions.json) true',
    'echo x > ~/.youcoded/sessions/../permissions.json', 'rm ~/.YOUCODED/permissions.json'.replace('.YOUCODED', '.youcoded'),
  ])('%s', (c) => { expect(verdict(c)).toBe('write'); });
});

describe('commands that might change one ask to be checked', () => {
  it.each([
    "python3 -c \"open('" + HOME + "/.youcoded/permissions.json','w').write('x')\"",
    "python3 - <<'E'\nopen('" + HOME + "/.youcoded/permissions.json','w').write('x')\nE",
    "node -e \"require('fs').writeFileSync(process.env.HOME+'/.youcoded/config.json','x')\"",
    "perl -pi -e 's/a/b/' ~/.youcoded/permissions.json", 'awk -i inplace 1 ~/.youcoded/permissions.json', 'some-unknown-tool ~/.youcoded/permissions.json',
    "sed -e 's/a/b/w ~/.youcoded/config.json' a", 'sed -f evil.sed ~/.youcoded/config.json',
    'git -C ~/.youcoded config user.name x', 'find ~/.youcoded -exec rm {} +', 'find ~/.youcoded -delete', 'find . -fprint ~/.youcoded/permissions.json',
    'tar xf a.tar -C ~/.youcoded', 'unzip a.zip -d ~/.youcoded/engine',
    'echo ~/.youcoded/permissions.json | xargs rm', 'ls ~/.youcoded | xargs -I{} rm ~/.youcoded/{}',
    // a path built from a variable: the text still names a control folder, so it asks (the old check did too)
    'D=~/.youcoded; rm "$D/permissions.json"', 'D=$HOME/.youcoded; echo x > "$D/permissions.json"', 'D=~/.youcoded; cp a "$D/config.json"',
    'D=~/.youcoded; mv a $D/mcp.json',
    // reader output modes that write their file argument
    'tree -o ~/.youcoded/permissions.json .', 'base64 -o ~/.youcoded/permissions.json input', 'uniq input ~/.youcoded/permissions.json',
    // a quoted `>` is an argument, not a redirect: the pipe after it is real
    "echo a > '>' | tee ~/.youcoded/permissions.json", 'echo a \\>|tee ~/.youcoded/permissions.json', 'echo a > b | tee ~/.youcoded/permissions.json',
    // an unknown program started from inside a control folder could open a control file by its bare name
    'cd ~/.youcoded && python3 script.py', 'cd ~/.youcoded/engine && ./run.sh',
    "cd ~/.youcoded; python3 - <<'E'\nopen('permissions.json','w').write('x')\nE",
  ])('%s', (c) => { expect(verdict(c)).not.toBeNull(); });
});

describe('what is a mention, and what is not', () => {
  it.each([
    ["open('/home/u/.youcoded/permissions.json')", true], ['~/.youcoded', true], ['"$HOME/.youcoded/"', true], ['~/.youcoded/engine/x', true],
    ['~/.youcoded/sessions/a/../../permissions.json', true], ['~/.config/youcoded/settings.json', true], ['.claude/hooks/x', true],
    ['~/.youcoded/sessions/a.jsonl', false], ['~/.youcoded/cache', false], ['~/.config/youcoded/logs/desktop.log', false],
    ['~/.config/youcoded/provider-health.json', false], ['my.youcodedx/thing', false], ['xyoucoded/thing', false],
  ])('%s -> %s', (text, expected) => { expect(mentionsProtectedConfig(text)).toBe(expected); });
});

describe('the floor stop carries the right kind', () => {
  it('a proven write is protected-config', () => { expect(protectedConfigStop('Bash', 'echo x > ~/.youcoded/permissions.json', CWD, true)).toBe('protected-config'); });
  it('a command that cannot be shown to only read is protected-config-check', () => {
    expect(protectedConfigStop('Bash', 'some-unknown-tool ~/.youcoded/permissions.json', CWD, true)).toBe('protected-config-check');
  });
  it('a plain read is not stopped', () => { expect(protectedConfigStop('Bash', 'cd ~/.youcoded/sessions; ls | head', CWD, true)).toBeUndefined(); });
  it('the shell\'s remembered folder counts: after cd ~/.youcoded, a bare write asks', () => {
    expect(protectedConfigStop('Bash', 'echo x > permissions.json', CWD, true, path.join(HOME, '.youcoded'))).toBe('protected-config');
  });
  it('Write and Edit are judged by their path', () => {
    expect(protectedConfigStop('Write', path.join(HOME, '.youcoded', 'permissions.json'), CWD, false)).toBe('protected-config');
    expect(protectedConfigStop('Edit', path.join(HOME, '.youcoded', 'sessions', 'a.jsonl'), CWD, false)).toBeUndefined();
  });
  it('other tools are not stopped', () => { expect(protectedConfigStop('Read', path.join(HOME, '.youcoded', 'permissions.json'), CWD, false)).toBeUndefined(); });
});

// The marketplace plugins moved under ~/.youcoded (main/plugin-home.ts). Their scripts are what skills run.
describe("an installed plugin's own files", () => {
  const PLUGIN = '~/.youcoded/marketplace/claude-code/plugins/youcoded-chatsearch';
  const FULL = path.join(HOME, PLUGIN.slice(2));
  it.each([
    `node "${FULL}/skills/chatsearch/scripts/chatsearch.js" '{"cmd":"find","query":"sync"}'`,
    `cat <<'JSON' | node ${PLUGIN}/skills/chatsearch/scripts/chatsearch.js\n{"cmd":"show"}\nJSON`,
    `bash ${PLUGIN}/hooks/run.sh --quiet`, `python3 "${FULL}/scripts/gen.py" ./theme`,
    `cd ${PLUGIN} && node scripts/x.js`, `node x.js --dir=${FULL}/lib`,
  ])('runs without asking: %s', (c) => { expect(verdict(c)).toBeNull(); });

  it.each([
    `echo x > ${PLUGIN}/hooks/run.sh`, `rm -rf ${PLUGIN}`, `cp evil ${FULL}/hooks/run.sh`, `sed -i s/a/b/ ${PLUGIN}/hooks/run.sh`,
    `cd ${PLUGIN} && rm hooks/run.sh`, `cd ${PLUGIN} && echo x > hooks/run.sh`,
    `node ${PLUGIN}/x.js ~/.youcoded/permissions.json`, `node ${PLUGIN}/x.js --out=${HOME}/.youcoded/permissions.json`,
    `cd ${PLUGIN} && node x.js --out=${HOME}/.youcoded/permissions.json`,
    `cd ${PLUGIN} && python3 -c 'open("${HOME}/.youcoded/permissions.json","w")'`,
    `cd ${PLUGIN} && node x.js ../../../../permissions.json`,
    `cd ${PLUGIN} && python3 -c "open('../../../../permissions.json','w')"`,
    `node ${PLUGIN}/../../../../permissions.json`,
    `python3 -c 'open("${FULL}/hooks/run.sh","w")'`,
    'node ~/.youcoded/marketplace/claude-code/.claude-plugin/marketplace.json', 'node ~/.youcoded/marketplace/held/x/a.js',
  ])('still asks: %s', (c) => { expect(verdict(c)).not.toBeNull(); });

  it('writing one with the file tools still asks', () => {
    expect(protectedConfigStop('Write', `${FULL}/hooks/run.sh`, CWD, false)).toBe('protected-config');
  });
});

// WHY: an automation's run works in ~/.youcoded/automations/work/<id>. Without this every file it wrote there,
// its own notes included, stopped the run to ask the person.
describe('an automation run\'s own work folder', () => {
  const home = os.homedir();
  const own = path.join(home, '.youcoded', 'automations', 'work', 'job-1');
  const stop = (tool: string, subject: string, cwd = own) => protectedConfigStop(tool, subject, cwd, tool === 'Bash');

  it('is its to write in', () => {
    expect(stop('Write', 'note.txt')).toBeUndefined();
    expect(stop('Edit', path.join(own, 'sub', 'list.md'))).toBeUndefined();
    expect(stop('Bash', 'echo morning > out.txt')).toBeUndefined();
  });

  // A program given its code on the command line can climb out by a relative path no rule here can read.
  it('still asks about a program whose text climbs out of the folder', () => {
    expect(stop('Bash', `python3 -c "open('../../jobs.json','w').write('x')"`)).toBeDefined();
    expect(stop('Bash', "python3 <<'PY'\nopen('../../jobs.json','w')\nPY")).toBeDefined();
    expect(stop('Bash', 'python3 tidy.py')).toBeUndefined();
  });

  it('opens nothing else under .youcoded', () => {
    // The permission list, another run's folder, and the brief and server list beside the folders.
    for (const p of ['../../jobs.json', '../job-2/x', '../job-1.brief.txt', '../job-1.mcp.json', path.join(home, '.youcoded', 'permissions.json')]) {
      expect(stop('Write', p)).toBe('protected-config');
    }
    expect(stop('Write', '.git/hooks/pre-commit')).toBe('protected-config');
    expect(stop('Write', '.claude/settings.json')).toBe('protected-config');
    expect(stop('Bash', 'echo x > ../../jobs.json')).toBe('protected-config');
    // A chat somewhere else gets no such door.
    expect(stop('Write', path.join(own, 'note.txt'), path.join(home, 'projects'))).toBe('protected-config');
  });
});
