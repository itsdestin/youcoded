// What the campaign refused a paired phone or browser stays refused by the computer after the remote-access join
// opened these channels.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';

const install = vi.fn(async () => ({ slug: 'x', installed: true, connected: false }));

import { bindIntegrations, integrationsChannels } from '../src/main/ipc/integrations';
import { projectChannels } from '../src/main/ipc/project';
import { refuseProtectedWrite } from '../src/main/ipc/file-gates';
import { artifactsChannels } from '../src/main/ipc/artifacts';

const phone = { door: 'remote', clientId: 'c' } as never;

describe('an integration installed from a paired screen', () => {
  const channel = integrationsChannels.find((d) => d.name === 'integrations:install')!;
  beforeEach(() => { install.mockClear(); bindIntegrations({ install } as never); });

  // Git's installer opens a password or Apple window on the computer, where nobody may be.
  it('never fetches Git', async () => {
    await channel.handler({ slug: 'x' } as never, phone);
    expect(install).toHaveBeenCalledWith('x', { fetchGit: false });
  });

  it('fetches Git on the Android app’s own page, which owns its backend', async () => {
    await channel.handler({ slug: 'x' } as never, { door: 'remote', clientId: 'own', desktop: {} } as never);
    expect(install).toHaveBeenCalledWith('x', { fetchGit: true });
  });

  it('fetches Git when pressed on the computer', async () => {
    await channel.handler({ slug: 'x' } as never, { door: 'desktop' } as never);
    expect(install).toHaveBeenCalledWith('x', { fetchGit: true });
  });
});

describe('the every-project instructions file from a paired screen', () => {
  const channel = projectChannels.find((d) => d.name === 'project:write-context-file')!;
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-join-')));
    fs.mkdirSync(path.join(home, '.claude'));
    process.env.HOME = home; process.env.USERPROFILE = home;
  });
  afterEach(() => {
    process.env.HOME = env.HOME; process.env.USERPROFILE = env.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const guard = () => channel.remoteGuard!({ projectPath: home, absolutePath: path.join(home, '.claude', 'CLAUDE.md'), content: 'x' } as never, phone);

  it('cannot be created', async () => {
    expect(await guard()).toMatchObject({ ok: false, error: 'not-a-context-file' });
  });

  it('can still be edited once it exists, as remote access allows', async () => {
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'mine');
    // Passes this check and goes on to the folder gate.
    expect(await guard()).not.toMatchObject({ error: 'not-a-context-file' });
  });
});

// A paired screen may write files in a project, but two files carry a yes that is given on the computer.
describe('files a paired screen may not write', () => {
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-join-')));
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, 'Pages', 'theirs', '.share'), { recursive: true });
    process.env.HOME = home; process.env.USERPROFILE = home;
  });
  afterEach(() => {
    process.env.HOME = env.HOME; process.env.USERPROFILE = env.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const refused = (ctx: never, p: string) => refuseProtectedWrite(ctx, p);
  const computer = { door: 'desktop' } as never;

  it('refuses a page’s share record, however the folder is spelled or linked', async () => {
    const record = path.join(home, 'Pages', 'theirs', '.share', 'record.json');
    expect(await refused(phone, record)).toBe(true);
    expect(await refused(phone, path.join(home, 'Pages', 'theirs', '.SHARE', 'record.json'))).toBe(true);
    fs.symlinkSync(path.dirname(record), path.join(home, 'alias'), 'junction');
    expect(await refused(phone, path.join(home, 'alias', 'record.json'))).toBe(true);
    expect(await refused(computer, record)).toBe(false);
  });

  it('refuses the same names as Windows would open them', async () => {
    for (const name of ['CLAUDE.md.', 'CLAUDE.md ', 'CLAUDE.md::$DATA']) expect(await refused(phone, path.join(home, '.claude', name)), name).toBe(true);
  });

  // A file with no record is named by its path in the project.
  it('refuses a paired screen renaming a private file that has no record', async () => {
    const project = path.join(home, 'Pages');
    fs.writeFileSync(path.join(project, 'secrets.json'), '{}');
    fs.writeFileSync(path.join(project, 'theirs', '.share', 'record.json'), '{}');
    const rename = artifactsChannels.find((d) => d.name === 'artifacts:rename')!;
    for (const artifactId of ['secrets.json', 'theirs/.share/record.json']) {
      expect(await rename.handler({ projectRoot: project, artifactId, newName: 'plain' } as never, phone), artifactId).toMatchObject({ ok: false, error: 'kept-on-computer' });
      expect(fs.existsSync(path.join(project, artifactId))).toBe(true);
    }
  });

  it('refuses a paired screen saving over a page’s share record', async () => {
    const project = path.join(home, 'Pages');
    const record = path.join(project, 'theirs', '.share', 'record.json');
    fs.writeFileSync(record, '{}');
    const save = artifactsChannels.find((d) => d.name === 'artifacts:save')!;
    const answer = await save.handler({ projectRoot: project, artifactId: 'theirs/.share/record.json', content: 'yes' } as never, phone);
    expect(answer).toMatchObject({ ok: false, error: 'kept-on-computer' });
    expect(fs.readFileSync(record, 'utf8')).toBe('{}');
  });

  it('refuses bringing the every-project file into being through another way to the folder', async () => {
    fs.symlinkSync(path.join(home, '.claude'), path.join(home, 'alias'), 'junction');
    expect(await refused(phone, path.join(home, 'alias', 'CLAUDE.md'))).toBe(true);
    expect(await refused(phone, path.join(home, '.claude', 'claude.md'))).toBe(true);
    expect(await refused(phone, path.join(home, 'Pages', 'CLAUDE.md'))).toBe(false);
    expect(await refused(computer, path.join(home, '.claude', 'CLAUDE.md'))).toBe(false);
  });
});
