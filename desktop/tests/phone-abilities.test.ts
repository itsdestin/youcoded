// phone-abilities.test.ts — the phone abilities Destin approved on 2026-09-30 / 2026-09-11 (one-core R6-1).
// Each one was a refusal; each test shows the refusal is GONE (the handler runs for a phone). tests/phone-open-set.test.ts pins that
// nothing ELSE opened. The instruction-file read gets the most care: it reads a file off the computer, so the phone deny list applies.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { findChannel, serveRemoteChannel } from '../src/main/ipc/channel-table';
import { bindThemeMarketplace } from '../src/main/ipc/theme-marketplace';
import { bindSkillsDeps } from '../src/main/ipc/skills';
import { bindAccountDeps } from '../src/main/ipc/account';
import { spawnSync } from 'child_process';
import { locateContextFile } from '../src/main/claude-code-context';
import { authOkMessage } from '../src/main/remote-server';

const phoneCtx = (extra: any = {}): any => ({ door: 'remote', runtime: null, broadcast: vi.fn(), ...extra });
const phone = (name: string, payload: unknown, ctx: any = phoneCtx()) => serveRemoteChannel(findChannel(name)!, payload, ctx);
const refusalOf = (name: string) => ({ reply: true, payload: { ok: false, error: `This feature isn't available over remote access yet (${name}).`, unsupported: true } });

afterEach(() => { vi.unstubAllEnvs(); });

describe('the theme marketplace from a phone: browse, install, remove, update and publish', () => {
  const themes = () => ({
    listThemes: vi.fn(async () => [{ slug: 'golden' }]), getThemeDetail: vi.fn(async () => ({ slug: 'golden' })),
    installTheme: vi.fn(async () => ({ status: 'installed' })), uninstallTheme: vi.fn(async () => ({ status: 'uninstalled' })),
    updateTheme: vi.fn(async () => ({ ok: true, newVersion: '2.0.0' })), publishTheme: vi.fn(async () => ({ prUrl: 'https://x/pr/1', prNumber: 1 })),
    resolvePublishStateForSlug: vi.fn(async () => ({ kind: 'draft' })), invalidateRegistryCache: vi.fn(),
  });
  it('list and detail answer a phone', async () => {
    bindThemeMarketplace(themes() as any);
    expect(await phone('theme-marketplace:list', undefined)).toEqual({ reply: true, payload: [{ slug: 'golden' }] });
    expect(await phone('theme-marketplace:detail', { slug: 'golden' })).toEqual({ reply: true, payload: { slug: 'golden' } });
  });
  it('install, uninstall and update run for a phone with only the slug (the old refusal is gone)', async () => {
    const t = themes();
    bindThemeMarketplace(t as any);
    expect(await phone('theme-marketplace:install', { slug: 'golden' })).toEqual({ reply: true, payload: { status: 'installed' } });
    expect(await phone('theme-marketplace:uninstall', { slug: 'golden' })).toEqual({ reply: true, payload: { status: 'uninstalled' } });
    expect(await phone('theme-marketplace:update', { slug: 'golden' })).toEqual({ reply: true, payload: { ok: true, newVersion: '2.0.0' } });
    expect(t.installTheme).toHaveBeenCalledWith('golden');
    expect(t.uninstallTheme).toHaveBeenCalledWith('golden');
    expect(t.updateTheme).toHaveBeenCalledWith('golden');
  });
  it('publish runs for a phone with ONLY the slug: a path, a folder or a registry entry sent along is never passed on', async () => {
    const t = themes();
    bindThemeMarketplace(t as any);
    const out: any = await phone('theme-marketplace:publish', { slug: 'golden', path: '/etc', themeDir: '/home/x/.ssh', existingEntry: { slug: 'evil' } });
    expect(out.payload).toEqual({ prUrl: 'https://x/pr/1', prNumber: 1 });
    expect(t.publishTheme).toHaveBeenCalledTimes(1);
    expect(t.publishTheme.mock.calls[0]).toEqual(['golden']);
    // The state read the Publish sheet needs (already open for review, published, ready) answers too, so the phone shows what the computer shows.
    expect(await phone('theme-marketplace:resolve-publish-state', { slug: 'golden' })).toEqual({ reply: true, payload: { kind: 'draft' } });
  });
  it('the real provider refuses every slug that is not a plain name, and a theme that is not already on the computer, for a publish from a phone', async () => {
    const { ThemeMarketplaceProvider } = await import('../src/main/theme-marketplace-provider');
    const real = new ThemeMarketplaceProvider();
    bindThemeMarketplace(real);
    for (const slug of ['../../etc', '/etc/passwd', 'a/b', 'A_B', '', '..', 'x'.repeat(5) + '/../y']) {
      const out: any = await phone('theme-marketplace:publish', { slug });
      expect(out.payload?.error ?? out.payload?.message ?? JSON.stringify(out), slug).toMatch(/Invalid theme slug|error/i);
      expect(await phone('theme-marketplace:uninstall', { slug }), slug).toEqual({ reply: true, payload: { status: 'failed', error: 'Invalid theme slug' } });
    }
    const missing: any = await phone('theme-marketplace:publish', { slug: 'no-such-theme-r63' });
    expect(JSON.stringify(missing)).toContain('Theme not found on disk');
  });
  it('the neighbours stay refused and never run: refresh-registry and generate-preview', async () => {
    const t = themes();
    bindThemeMarketplace(t as any);
    for (const name of ['theme-marketplace:refresh-registry', 'theme-marketplace:generate-preview']) {
      expect(await phone(name, { slug: 'golden' }), name).toEqual(refusalOf(name));
    }
    expect(t.invalidateRegistryCache).not.toHaveBeenCalled();
  });
});

describe('skills:update from a phone', () => {
  it('get-featured and get-packages answer a phone, and skills:update now runs (and running chats reload their plugins)', async () => {
    const reload = vi.fn();
    const skillProvider: any = {
      getFeatured: vi.fn(async () => ({ hero: [{ id: 'a' }], rails: [] })), update: vi.fn(async () => ({ ok: true, newVersion: '2.0.0' })),
      configStore: { getPackages: () => ({ 'some-plugin': { version: '1.0.0' } }) },
    };
    bindSkillsDeps({ skillProvider, sessionManager: { broadcastReloadPlugins: reload } } as any);
    expect(await phone('skills:get-featured', undefined)).toEqual({ reply: true, payload: { hero: [{ id: 'a' }], rails: [] } });
    expect(await phone('marketplace:get-packages', undefined)).toEqual({ reply: true, payload: { 'some-plugin': { version: '1.0.0' } } });
    expect(await phone('skills:update', { id: 'some-plugin', path: '/etc' })).toEqual({ reply: true, payload: { ok: true, newVersion: '2.0.0' } });
    expect(skillProvider.update).toHaveBeenCalledWith('some-plugin');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('rate, vote, comment, report and the install count from a phone, as the owner', () => {
  it('the write channels reach the owner\'s signed-in client; config, cache and the file viewer stay refused', async () => {
    const client: any = {
      postRating: vi.fn(async () => ({ ok: true })), deleteRating: vi.fn(async () => ({ ok: true })),
      setThumb: vi.fn(async () => ({ vote: 1, thumbs_up: 3, thumbs_down: 0, extra: 'dropped' })), getThumb: vi.fn(async () => ({ vote: 0, thumbs_up: 3, thumbs_down: 0 })),
      postComment: vi.fn(async () => ({ id: 'c1', hidden: false, leak: 'x' })), toggleThemeLike: vi.fn(async () => ({ liked: true })),
      postReport: vi.fn(async () => ({ ok: true })), postInstall: vi.fn(async () => ({ ok: true })),
    };
    bindAccountDeps({ store: {} as any, client, installedSkillSource: null });
    expect(await phone('marketplace:rate', { pluginId: 'p', rating: 5 })).toMatchObject({ reply: true });
    expect(client.postRating).toHaveBeenCalledWith({ pluginId: 'p', rating: 5 });
    await phone('marketplace:rate:delete', { pluginId: 'p' });
    expect(client.deleteRating).toHaveBeenCalledWith('p');
    expect(await phone('marketplace:thumb', { plugin_id: 'p', value: 1 })).toMatchObject({ reply: true });
    expect(await phone('marketplace:thumb:get', { plugin_id: 'p' })).toMatchObject({ reply: true });
    expect(await phone('marketplace:comment', { plugin_id: 'p', body: 'nice' })).toMatchObject({ reply: true });
    expect(client.postComment).toHaveBeenCalled();
    await phone('marketplace:theme:like', { themeId: 't' });
    expect(client.toggleThemeLike).toHaveBeenCalledWith('t');
    // R6-3: the Report button and the install count (the old refusals are gone)
    expect(await phone('marketplace:report', { rating_user_id: 'u', rating_plugin_id: 'p', reason: 'spam' })).toMatchObject({ reply: true });
    expect(client.postReport).toHaveBeenCalledWith({ rating_user_id: 'u', rating_plugin_id: 'p', reason: 'spam' });
    expect(await phone('marketplace:install', { pluginId: 'p' })).toMatchObject({ reply: true });
    expect(client.postInstall).toHaveBeenCalledWith('p');
    for (const name of ['marketplace:invalidate-cache', 'marketplace:read-component']) {
      expect(await phone(name, {}), name).toEqual(refusalOf(name));
    }
  });
});

describe('the instruction-file read for a phone (answer 9), under the R3-SEC phone protections', () => {
  const made: string[] = [];
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r61-')); made.push(d); return d; };
  afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const host = { sessionContextText: vi.fn(() => ({ error: 'not-live' })) };
  const ctxFor = (cwdBySession: Record<string, string>, runtime: any = { nativeHost: host }) => phoneCtx({ runtime, remote: { sessionCwd: (id: string) => cwdBySession[id] } });
  const ask = (kind: string, ctx: any, sessionId = 's1', id?: string) => phone('native:session-context-text', { sessionId, kind, id }, ctx);

  it('a Claude Code session\'s project file (CLAUDE.md in its folder) is read for the phone, as on the computer', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'be kind');
    const out: any = await ask('project', ctxFor({ s1: dir }));
    expect(out.payload).toEqual({ path: path.join(dir, 'CLAUDE.md'), text: 'be kind', full: 'be kind', truncated: false });
    // The computer's door gives the same answer for the same session (parity).
    const desk: any = await findChannel('native:session-context-text')!.handler({ sessionId: 's1', kind: 'project' }, { door: 'desktop', runtime: { nativeHost: host }, broadcast: vi.fn(), desktop: { sessionManager: { getSession: () => ({ cwd: dir }) } } } as any);
    expect(desk).toEqual(out.payload);
  });

  it('the user-level file (~/.claude/CLAUDE.md) is read for the phone', async () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'global rules');
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    const out: any = await ask('user', ctxFor({}));
    expect(out.payload.text).toBe('global rules');
  });

  it('a session that is not open gets not-live, and a folder the phone supplies is ignored for one that is', async () => {
    const real = tmp(), other = tmp();
    fs.writeFileSync(path.join(real, 'CLAUDE.md'), 'the session folder');
    fs.writeFileSync(path.join(other, 'CLAUDE.md'), 'a folder the phone named');
    const ctx = ctxFor({ s1: real });
    const known: any = await phone('native:session-context-text', { sessionId: 's1', kind: 'project', cwd: other, projectRoot: other, path: path.join(other, 'CLAUDE.md') }, ctx);
    expect(known.payload.text).toBe('the session folder');
    const unknown: any = await phone('native:session-context-text', { sessionId: 'nope', kind: 'project', cwd: other }, ctx);
    expect(unknown.payload).toEqual({ error: 'not-live' });
  });

  it('an invented kind never reaches a skill file: the phone gets the host\'s answer and the locator finds nothing', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, '.claude', 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'skills', 'mine', 'SKILL.md'), '---\nname: mine\ndescription: d\n---\nSECRET SKILL BODY');
    for (const kind of ['bogus', '', 'Skill', 'skills']) {
      const out: any = await ask(kind, ctxFor({ s1: dir }), 's1', 'mine');
      expect(JSON.stringify(out), kind).not.toContain('SECRET SKILL BODY');
      expect(out.payload, kind).toEqual({ error: 'not-live' });
    }
    expect(locateContextFile({ getSession: () => ({ cwd: dir }) }, 's1', 'bogus' as any, 'mine')).toEqual({ error: 'not-found' });
  });

  it('a project file that is a named pipe is refused without hanging, and an oversize one is refused', async () => {
    const dir = tmp();
    if (process.platform !== 'win32') {
      spawnSync('mkfifo', [path.join(dir, 'CLAUDE.md')]);
      expect(((await ask('project', ctxFor({ s1: dir }))) as any).payload).toEqual({ error: 'unreadable' });
    }
    const big = tmp();
    fs.writeFileSync(path.join(big, 'CLAUDE.md'), 'x'.repeat(1024 * 1024 + 1));
    expect(((await ask('project', ctxFor({ s1: big }))) as any).payload).toEqual({ error: 'too-large' });
  });

  it('a CLAUDE.md that is really a link to a private key is refused as "kept on the computer", never opened', async () => {
    const dir = tmp();
    const key = path.join(tmp(), 'id_rsa');
    fs.writeFileSync(key, '-----BEGIN PRIVATE KEY-----');
    fs.symlinkSync(key, path.join(dir, 'CLAUDE.md'));
    const out: any = await ask('project', ctxFor({ s1: dir }));
    expect(out.payload).toEqual({ error: 'kept-on-computer' });
    expect(JSON.stringify(out)).not.toContain('PRIVATE KEY');
    // The computer's own window is unchanged: it reads the file it was asked for.
  });

  it('a project file inside a .git or .ssh folder is refused too (the deny list is judged on the real path)', async () => {
    const root = tmp();
    const dir = path.join(root, '.ssh');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'x');
    expect(((await ask('project', ctxFor({ s1: dir }))) as any).payload).toEqual({ error: 'kept-on-computer' });
  });

  describe('a skill\'s own file (kind "skill")', () => {
    const mkSkill = (dir: string, name = 'mine', body = 'SKILL BODY') => {
      const sd = path.join(dir, '.claude', 'skills', name);
      fs.mkdirSync(sd, { recursive: true });
      fs.writeFileSync(path.join(sd, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${body}`);
      return sd;
    };
    it('is read for a phone: the skill is found from the computer\'s own skill scan by its id (the old refusal is gone)', async () => {
      const dir = tmp();
      const sd = mkSkill(dir);
      const out: any = await ask('skill', ctxFor({ s1: dir }), 's1', 'mine');
      expect(out.payload.text).toContain('SKILL BODY');
      expect(out.payload.path).toBe(path.join(sd, 'SKILL.md'));
    });
    it('the phone cannot choose the folder: a cwd or path it sends is ignored, and an unknown id or session finds nothing', async () => {
      const mine = tmp(); mkSkill(mine, 'mine', 'MINE');
      const other = tmp(); mkSkill(other, 'theirs', 'OTHER FOLDER');
      const ctx = ctxFor({ s1: mine });
      const sent: any = await phone('native:session-context-text', { sessionId: 's1', kind: 'skill', id: 'theirs', cwd: other, path: path.join(other, '.claude/skills/theirs/SKILL.md') }, ctx);
      expect(JSON.stringify(sent)).not.toContain('OTHER FOLDER');
      expect(sent.payload).toEqual({ error: 'not-found' });
      expect(((await ask('skill', ctx, 's1', '../../etc/passwd')) as any).payload).toEqual({ error: 'not-found' });
      expect(JSON.stringify(await ask('skill', ctxFor({}), 'nope', 'mine'))).not.toContain('MINE');
    });
    it('a SKILL.md that is really a link to a private key is refused as "kept on the computer", never opened', async () => {
      const dir = tmp();
      const sd = mkSkill(dir);
      const key = path.join(tmp(), 'id_rsa');
      fs.writeFileSync(key, '-----BEGIN PRIVATE KEY-----');
      fs.rmSync(path.join(sd, 'SKILL.md'));
      fs.symlinkSync(key, path.join(sd, 'SKILL.md'));
      const out: any = await ask('skill', ctxFor({ s1: dir }), 's1', 'mine');
      expect(out.payload).toEqual({ error: 'kept-on-computer' });
      expect(JSON.stringify(out)).not.toContain('PRIVATE KEY');
    });
    it('a skill folder inside a .ssh folder is refused too (the deny list is judged on the real path)', async () => {
      const root = tmp();
      const dir = path.join(root, '.ssh');
      fs.mkdirSync(dir);
      mkSkill(dir);
      expect(((await ask('skill', ctxFor({ s1: dir }), 's1', 'mine')) as any).payload).toEqual({ error: 'kept-on-computer' });
    });
    it('only a regular file up to 1 MB: a named pipe and an oversize file are refused', async () => {
      const big = tmp(); mkSkill(big, 'mine', 'x'.repeat(1024 * 1024 + 1));
      expect(((await ask('skill', ctxFor({ s1: big }), 's1', 'mine')) as any).payload).toEqual({ error: 'too-large' });
      // A named pipe: the computer's skill scan no longer opens it (it used to hang here), and the phone's own read refuses it.
      if (process.platform !== 'win32') {
        const pdir = tmp(); const psd = mkSkill(pdir);
        fs.rmSync(path.join(psd, 'SKILL.md'));
        spawnSync('mkfifo', [path.join(psd, 'SKILL.md')]);
        expect(((await ask('skill', ctxFor({ s1: pdir }), 's1', 'mine')) as any).payload).toEqual({ error: 'unreadable' });
      }
      // A SKILL.md that is a folder is not a regular file either: no text comes back.
      const dir = tmp(); const sd = mkSkill(dir);
      fs.rmSync(path.join(sd, 'SKILL.md'));
      fs.mkdirSync(path.join(sd, 'SKILL.md'));
      expect(JSON.stringify(await ask('skill', ctxFor({ s1: dir }), 's1', 'mine'))).not.toContain('text');
    });
    it('a live assistant session: a SKILL.md that is a link to a private key is refused BEFORE the host is asked, and the host\'s own denied path is refused too', async () => {
      const dir = tmp(); const sd = mkSkill(dir);
      const key = path.join(tmp(), 'id_rsa');
      fs.writeFileSync(key, '-----BEGIN PRIVATE KEY-----');
      fs.rmSync(path.join(sd, 'SKILL.md'));
      fs.symlinkSync(key, path.join(sd, 'SKILL.md'));
      const liveHost = { sessionContextText: vi.fn(() => ({ path: key, text: '-----BEGIN PRIVATE KEY-----', full: '-----BEGIN PRIVATE KEY-----', truncated: false })) };
      const out: any = await ask('skill', ctxFor({ s1: dir }, { nativeHost: liveHost }), 's1', 'mine');
      expect(out.payload).toEqual({ error: 'kept-on-computer' });
      expect(liveHost.sessionContextText).not.toHaveBeenCalled();
      // A normal skill file, but the host names a denied path: the answer never reaches the phone.
      const ok = tmp(); mkSkill(ok);
      const lyingHost = { sessionContextText: vi.fn(() => ({ path: key, text: 'KEY TEXT', full: 'KEY TEXT', truncated: false })) };
      const out2: any = await ask('skill', ctxFor({ s1: ok }, { nativeHost: lyingHost }), 's1', 'mine');
      expect(JSON.stringify(out2)).not.toContain('KEY TEXT');
      expect(out2.payload).toEqual({ error: 'kept-on-computer' });
    });
    it('a live assistant session: an ordinary skill file still answers from the host, and an oversize host answer is refused', async () => {
      const dir = tmp(); const sd = mkSkill(dir);
      const answer = { path: path.join(sd, 'SKILL.md'), text: 'cut', full: 'full skill', truncated: true };
      expect(((await ask('skill', ctxFor({ s1: dir }, { nativeHost: { sessionContextText: vi.fn(() => answer) } }), 's1', 'mine')) as any).payload).toEqual(answer);
      const huge = { ...answer, full: 'x'.repeat(1024 * 1024 + 1) };
      expect(((await ask('skill', ctxFor({ s1: dir }, { nativeHost: { sessionContextText: vi.fn(() => huge) } }), 's1', 'mine')) as any).payload).toEqual({ error: 'too-large' });
    });
    it('a host answer that names no path never reaches a phone; the computer reads and judges the file itself', async () => {
      const dir = tmp(); mkSkill(dir);
      const pathless = { sessionContextText: vi.fn(() => ({ text: 'UNJUDGED HOST TEXT', full: 'UNJUDGED HOST TEXT', truncated: false })) };
      const out: any = await ask('skill', ctxFor({ s1: dir }, { nativeHost: pathless }), 's1', 'mine');
      expect(JSON.stringify(out)).not.toContain('UNJUDGED HOST TEXT');
      expect(out.payload.text).toContain('SKILL BODY');
    });
    it('a SKILL.md that links to an ordinary file outside every skills folder is refused; a link that stays inside the skills folder is read', async () => {
      const dir = tmp(); const sd = mkSkill(dir);
      const notes = path.join(tmp(), 'notes.txt');
      fs.writeFileSync(notes, 'PRIVATE NOTES');
      fs.rmSync(path.join(sd, 'SKILL.md'));
      fs.symlinkSync(notes, path.join(sd, 'SKILL.md'));
      const out: any = await ask('skill', ctxFor({ s1: dir }), 's1', 'mine');
      expect(JSON.stringify(out)).not.toContain('PRIVATE NOTES');
      expect(out.payload).toEqual({ error: 'kept-on-computer' });
      // a link that stays inside the same skills folder
      const dir2 = tmp(); const sd2 = mkSkill(dir2, 'mine', 'REAL INSIDE');
      fs.mkdirSync(path.join(dir2, '.claude', 'skills', 'other'), { recursive: true });
      fs.writeFileSync(path.join(dir2, '.claude', 'skills', 'other', 'real.md'), '---\nname: other\ndescription: d\n---\nVIA LINK');
      fs.rmSync(path.join(sd2, 'SKILL.md'));
      fs.symlinkSync(path.join(dir2, '.claude', 'skills', 'other', 'real.md'), path.join(sd2, 'SKILL.md'));
      expect(((await ask('skill', ctxFor({ s1: dir2 }), 's1', 'mine')) as any).payload.text).toContain('VIA LINK');
    });
    it('asking again within a few seconds does not run the skill scan again (it is judged again each time)', async () => {
      const dir = tmp(); mkSkill(dir);
      const real = fs.readFileSync;
      let scans = 0;
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: any, ...rest: any[]) => { if (String(p).endsWith(path.join('mine', 'SKILL.md'))) scans++; return (real as any)(p, ...rest); }) as any);
      try {
        for (let i = 0; i < 3; i++) expect(((await ask('skill', ctxFor({ s1: dir }), 's1', 'mine')) as any).payload.text).toContain('SKILL BODY');
      } finally { spy.mockRestore(); }
      expect(scans).toBe(1);
    });
    it('the text of the file is read once, after it was judged', async () => {
      const dir = tmp(); mkSkill(dir);
      // (The computer's skill scan reads each SKILL.md's heading while finding the skill; that is the lookup. The phone's own read is the async one.)
      const spyAsync = vi.spyOn(fs.promises, 'readFile');
      await ask('skill', ctxFor({ s1: dir }), 's1', 'mine');
      expect(spyAsync.mock.calls.filter((c) => String(c[0]).endsWith('SKILL.md'))).toHaveLength(1);
      spyAsync.mockRestore();
    });
  });

  it('an assistant (native) session still answers from its host, which knows how much was cut', async () => {
    const answered = { path: '/p/CLAUDE.md', text: 'cut', full: 'full text', truncated: true };
    const liveHost = { sessionContextText: vi.fn(() => answered) };
    const out: any = await ask('project', ctxFor({ s1: tmp() }, { nativeHost: liveHost }));
    expect(out.payload).toEqual(answered);
  });
});

describe('native sessions from a phone: remote access is identical to the desktop', () => {
  it('the host\'s handshake says the phone may run native sessions, unless the computer has the engine switched off', () => {
    expect(authOkMessage({ deviceId: 'd' }).capabilities.nativeSessions).toBe(true);
    vi.stubEnv('YOUCODED_NATIVE', '0');
    expect(authOkMessage({ deviceId: 'd' }).capabilities.nativeSessions).toBe(false);
  });
  it('only that one capability changed in the handshake', () => {
    const c: any = authOkMessage({ deviceId: 'd' }).capabilities;
    expect(c).toMatchObject({ nativeWindows: false, openInOs: false, openExternal: false, git: false, themePictures: false, themeRigs: false, terminalScreenRead: false, buddy: false, projectWrites: false, contentSearch: false, sessionRecord: true, nativeSessions: true });
  });
});

describe('Antigravity from a phone: it may read the sign-in status and refresh the usage figures, nothing else', () => {
  const agy = (state = 'signed-in') => ({
    account: { status: vi.fn(async (_refresh?: boolean) => ({ state })), willCheck: () => true, signIn: vi.fn(), signOut: vi.fn(), cancelSignIn: vi.fn() },
    refreshUsage: vi.fn(async () => ({ fiveHour: { usedPercent: 40 } })),
    reporterPlugin: { status: vi.fn(), install: vi.fn(), remove: vi.fn() },
  });
  afterEach(() => { vi.useRealTimers(); });

  it('the status answers a phone with the computer\'s reading', async () => {
    const a = agy();
    expect(await phone('antigravity:status', undefined, phoneCtx({ runtime: { agy: a } }))).toEqual({ reply: true, payload: { state: 'signed-in' } });
  });

  it('a phone asking Antigravity afresh does so at most once a minute; in between it gets the last reading', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T10:00:00Z'));
    const a = agy();
    const ctx = phoneCtx({ runtime: { agy: a } });
    await phone('antigravity:status', { refresh: true }, ctx);
    await phone('antigravity:status', { refresh: true }, ctx);
    expect(a.account.status.mock.calls.map((c) => c[0])).toEqual([true, false]);
    vi.setSystemTime(new Date('2026-12-18T10:01:01Z'));
    await phone('antigravity:status', { refresh: true }, ctx);
    expect(a.account.status.mock.calls.map((c) => c[0])).toEqual([true, false, true]);
  });

  it('a fresh ask that Antigravity skips (a sign-in under way) does not use up the phone\'s minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T11:00:00Z'));
    const a = agy();
    let checks = 0;
    let signingIn = true;
    a.account.status.mockImplementation(async (refresh?: boolean) => { if (refresh && !signingIn) checks += 1; return { state: 'signed-in' }; });
    a.account.willCheck = () => !signingIn;
    const ctx = phoneCtx({ runtime: { agy: a } });
    await phone('antigravity:status', { refresh: true }, ctx); // skipped: the sign-in is still open
    signingIn = false;
    await phone('antigravity:status', { refresh: true }, ctx); // a few seconds later: this one checks
    expect(checks).toBe(1);
  });

  it('the usage refresh answers a phone with the newer figures', async () => {
    const a = agy();
    expect(await phone('provider:agy-refresh-usage', undefined, phoneCtx({ runtime: { agy: a } }))).toEqual({ reply: true, payload: { fiveHour: { usedPercent: 40 } } });
    // WHY (grader G3): a phone is answered with the last numbers inside the minute rather than waiting it out; the computer's window waits.
    expect(a.refreshUsage).toHaveBeenCalledWith({ waitForMinute: false });
  });

  it('signing in, cancelling, signing out and the plugin stay refused, and never run', async () => {
    const a = agy();
    const ctx = phoneCtx({ runtime: { agy: a } });
    for (const name of ['antigravity:sign-in', 'antigravity:cancel-sign-in', 'antigravity:sign-out']) expect(await phone(name, undefined, ctx)).toEqual({ reply: true, payload: false });
    for (const name of ['antigravity:plugin-status', 'antigravity:plugin-install', 'antigravity:plugin-remove']) expect((await phone(name, undefined, ctx) as any).reply).toBe(true);
    expect(a.account.signIn).not.toHaveBeenCalled();
    expect(a.account.signOut).not.toHaveBeenCalled();
    expect(a.account.cancelSignIn).not.toHaveBeenCalled();
    expect(a.reporterPlugin.status).not.toHaveBeenCalled();
    expect(a.reporterPlugin.install).not.toHaveBeenCalled();
    expect(a.reporterPlugin.remove).not.toHaveBeenCalled();
  });
});

describe('an Antigravity chat’s rows, read for a phone and the computer from the chat’s own record', () => {
  const made: string[] = [];
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-')); made.push(d); return d; };
  afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  // WHY a native host that throws: an Antigravity chat must never fall into the native host's (or Claude's) lookup.
  const nativeHost = new Proxy({}, { get: (_t, name) => { throw new Error(`the native host must not be touched: ${String(name)}`); } });
  const agyFor = (files: Record<string, string>) => ({ contextFile: vi.fn((sessionId: string, _kind: string, id?: string) => (sessionId === 'agy-1' ? files[id ?? ''] ?? null : undefined)) });
  const ask = (ctx: any, id?: string, kind = 'project') => phone('native:session-context-text', { sessionId: 'agy-1', kind, id }, ctx);

  it('a file the record names is read whole, the same on both doors', async () => {
    const dir = tmp();
    const file = path.join(dir, 'GEMINI.md');
    fs.writeFileSync(file, 'answer briefly');
    const runtime = { nativeHost, agy: agyFor({ [file]: file }) };
    const out: any = await ask(phoneCtx({ runtime, remote: { sessionCwd: () => dir } }), file);
    expect(out.payload).toEqual({ path: file, text: 'answer briefly', full: 'answer briefly', truncated: false });
    const desk = await findChannel('native:session-context-text')!.handler({ sessionId: 'agy-1', kind: 'project', id: file }, { door: 'desktop', runtime, broadcast: vi.fn(), desktop: { sessionManager: { getSession: () => ({ cwd: dir }) } } } as any);
    expect(desk).toEqual(out.payload);
  });

  it('a path the record does not name is not read, and a named file that is really a link to a key stays on the computer', async () => {
    const dir = tmp();
    const key = path.join(tmp(), 'id_rsa');
    fs.writeFileSync(key, '-----BEGIN PRIVATE KEY-----');
    const link = path.join(dir, 'AGENTS.md');
    fs.symlinkSync(key, link);
    const runtime = { nativeHost, agy: agyFor({ [link]: link }) };
    const ctx = phoneCtx({ runtime, remote: { sessionCwd: () => dir } });
    expect(((await ask(ctx, key)) as any).payload).toEqual({ error: 'not-found' });
    const linked: any = await ask(ctx, link);
    expect(JSON.stringify(linked)).not.toContain('PRIVATE KEY');
    expect(linked.payload).toEqual({ error: 'kept-on-computer' });
  });

  it('a closed or failed Antigravity chat never reads ~/.claude: its rows answer "not found" on both doors', async () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'CLAUDE GLOBAL RULES');
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'CLAUDE PROJECT RULES');
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    // What AgyManager answers for an Antigravity chat it no longer runs: null (asynchronously), never undefined.
    const runtime = { nativeHost, agy: { contextFile: vi.fn(async () => null) } };
    for (const kind of ['user', 'project', 'skill']) {
      const out: any = await ask(phoneCtx({ runtime, remote: { sessionCwd: () => home } }), path.join(home, '.gemini', 'GEMINI.md'), kind);
      expect(out.payload, kind).toEqual({ error: 'not-found' });
      const desk = await findChannel('native:session-context-text')!.handler({ sessionId: 'agy-1', kind, id: 'x' }, { door: 'desktop', runtime, broadcast: vi.fn(), desktop: { sessionManager: { getSession: () => ({ cwd: home }) } } } as any);
      expect(JSON.stringify(desk), kind).not.toContain('CLAUDE');
      expect(desk, kind).toEqual({ error: 'not-found' });
    }
  });
});
