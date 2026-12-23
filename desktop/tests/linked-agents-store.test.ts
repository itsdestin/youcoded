// Which outside agents are offered (main/acp/linked-agents.ts): only what is on the computer, all OFF until switched on.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LinkedAgents, findProgram, splitCommand } from '../src/main/acp/linked-agents';
import { NativeHome } from '../src/main/native-home';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function rig(installed = ['opencode', 'gemini', 'my-agent', 'agy']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-linked-store-'));
  dirs.push(root);
  const make = () => new LinkedAgents(new NativeHome(root), async (c) => (installed.includes(c) ? `/bin/${c}` : null));
  return { root, make, store: make() };
}

describe('outside agents list', () => {
  it('lists only what is installed, all switched off', async () => {
    const { store } = rig();
    const rows = await store.list();
    expect(rows.map((r) => [r.id, r.enabled])).toEqual([['opencode', false], ['gemini', false]]);
    expect(store.enabledNow()).toEqual([]);
    expect(store.specFor('opencode')).toBeNull();
  });

  it('remembers a switch', async () => {
    const { store, make } = rig();
    expect((await store.setEnabled('gemini', true)).ok).toBe(true);
    const again = make();
    await again.load();
    expect(again.enabledNow()).toEqual([{ id: 'gemini', name: 'Gemini CLI' }]);
    expect(again.specFor('Gemini CLI')).toEqual({ id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'] });
    await again.setEnabled('gemini', false);
    expect(again.enabledNow()).toEqual([]);
  });

  it('adds the person’s own command switched off, and removes it', async () => {
    const { store } = rig();
    const added = await store.add('Mine', 'my-agent --profile "night shift"');
    expect(added.ok && added.agents.find((a) => a.id === 'Mine')).toMatchObject({ enabled: false, custom: true, found: true });
    await store.setEnabled('Mine', true);
    expect(store.specFor('mine')!.args).toEqual(['--profile', 'night shift']);
    const removed = await store.remove('Mine');
    expect(removed.ok && removed.agents.some((a) => a.id === 'Mine')).toBe(false);
    expect(store.enabledNow()).toEqual([]);
  });

  it('refuses Antigravity, a program that is not there, a taken name and shell characters', async () => {
    const { store } = rig();
    for (const [name, command] of [['A', 'agy acp'], ['B', 'nothing-here'], ['OpenCode', 'my-agent'], ['C', 'my-agent a&b'], ['D', 'my-agent "x']]) {
      expect((await store.add(name, command)).ok).toBe(false);
    }
  });

  it('offers nothing from a damaged file', async () => {
    const { store, root } = rig();
    fs.mkdirSync(path.join(root, '.youcoded'));
    fs.writeFileSync(path.join(root, '.youcoded', 'linked-agents.json'), 'not json');
    await store.load();
    expect(store.enabledNow()).toEqual([]);
  });

  // An app opened from a menu has no terminal startup file on its PATH.
  it.skipIf(process.platform === 'win32')('finds a program in the folder OpenCode installs to', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-linked-home-'));
    dirs.push(home);
    const program = path.join(home, '.opencode', 'bin', 'yc-fake-opencode');
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(program, '#!/bin/sh\n', { mode: 0o755 });
    expect(await findProgram('yc-fake-opencode', home)).toBe(program);
  });

  it('splits a command without a shell', () => {
    expect(splitCommand('a  "b c" \'d\' ""')).toEqual(['a', 'b c', 'd', '']);
    expect(splitCommand('a "b')).toBeNull();
  });
});
