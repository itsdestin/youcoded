// What the campaign refused a paired phone or browser stays refused by the computer after the remote-access join
// opened these channels.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';

const install = vi.fn(async () => ({ slug: 'x', installed: true, connected: false }));

import { bindIntegrations, integrationsChannels } from '../src/main/ipc/integrations';
import { projectChannels } from '../src/main/ipc/project';

const phone = { door: 'remote', clientId: 'c' } as never;

describe('an integration installed from a paired screen', () => {
  const channel = integrationsChannels.find((d) => d.name === 'integrations:install')!;
  beforeEach(() => { install.mockClear(); bindIntegrations({ install } as never); });

  // Git's installer opens a password or Apple window on the computer, where nobody may be.
  it('never fetches Git', async () => {
    await channel.handler({ slug: 'x' } as never, phone);
    expect(install).toHaveBeenCalledWith('x', { fetchGit: false });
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
