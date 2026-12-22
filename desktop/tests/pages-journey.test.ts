// The main Pages journeys through the SAME channel table a window uses, with the real services and real files
// (only the computer's Open/Save windows and the automation's model run are stand-ins): make a page, open it, change
// it, let it save a file, make and run and pause an automation, share it as a file and add it back.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (load) => { const real = await load<typeof import('node:os')>(); return { ...real, default: { ...real, homedir: () => home.dir || real.homedir() }, homedir: () => home.dir || real.homedir() }; });

import { findChannel } from '../src/main/ipc/channel-table';
import { IPC } from '../src/shared/backend-contract';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';
import { initPageSharingService } from '../src/main/pages/sharing/sharing-service';
import { initAutomationsService } from '../src/main/automations/automations-service';

let root: string; let personal: string; let userData: string;
let pages: ReturnType<typeof initPagesService>;
let automations: ReturnType<typeof initAutomationsService>;
let sharing: ReturnType<typeof initPageSharingService>;
let saveTo = ''; let openFrom = '';
const runs: string[] = [];
const sender = { id: 41, isDestroyed: () => false, send: () => {}, once: () => {}, on: () => {} };
const call = (name: string, payload?: unknown) =>
  findChannel(name)!.handler(payload, { door: 'desktop', runtime: null, windowId: sender.id, sender, broadcast: () => {} } as never) as Promise<any>;
const ID = 'personal:budget';

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pages-journey-')));
  home.dir = path.join(root, 'home'); personal = path.join(root, 'Personal'); userData = path.join(root, 'userData');
  await fs.mkdir(path.join(home.dir, 'Documents'), { recursive: true });
  const dialogs = { showOpen: async () => [openFrom], showSave: async () => saveTo };
  pages = initPagesService({
    personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => userData,
    connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())),
    fileDialogs: { ...dialogs, showFolder: async () => null, trash: async () => {} } as never, broadcast: () => {},
  });
  automations = initAutomationsService({
    dir: () => path.join(root, 'automations'), broadcast: () => {},
    engineFor: () => (run) => { runs.push(run.job.name); return { done: Promise.resolve({ summary: 'done' }), stop: () => {} }; },
  });
  sharing = initPageSharingService({
    pages: { pageDir: (id) => pages.store.pageDir(id), listIds: async () => (await pages.store.list()).map((p) => p.id), versions: pages.versions },
    userDataDir: () => userData, personalPagesDir: () => path.join(personal, 'Pages'), projectPagesDir: async () => null,
    github: () => null, fetchFn: (async () => { throw new Error('offline'); }) as typeof fetch, appVersion: '1.0.0',
    sharer: () => ({ homeDir: home.dir, userName: 'sam' }) as never, dialogs, automationModel: () => ({ name: 'm', subscription: true }) as never,
    broadcastUpdates: () => {},
  });
});
afterAll(async () => { pages.stop(); sharing.stop(); automations.stop(); await automations.store.whenSaved(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('Pages journeys', () => {
  it('a new page shows in the library, opens, keeps its changes and saves a file', async () => {
    const dir = path.join(personal, 'Pages', 'budget');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Budget', description: 'Money', connections: [{ id: 'f', kind: 'files', level: 'pick', access: 'readwrite' }] }));
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>one</h1>');

    expect((await call(IPC.PAGES_LIST)).map((p: any) => p.name)).toContain('Budget');
    expect(await call(IPC.PAGES_GET, { id: ID })).toMatchObject({ ok: true, page: { html: '<h1>one</h1>' } });

    await fs.writeFile(path.join(dir, 'page.html'), '<h1>two</h1>');
    expect(await call(IPC.PAGES_GET, { id: ID })).toMatchObject({ ok: true, page: { html: '<h1>two</h1>' } });
    expect(await call(IPC.PAGES_SET_DATA, { id: ID, data: { bills: [1, 2] } })).toMatchObject({ ok: true });
    expect((await call(IPC.PAGES_GET, { id: ID })).page.data).toEqual({ bills: [1, 2] });

    // Not before the person allows it.
    saveTo = path.join(home.dir, 'Documents', 'bills.csv');
    expect(await call(IPC.PAGES_FILES, { id: ID, request: { op: 'saveAs', suggestedName: 'bills.csv', data: 'a,1' } })).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
    expect(await call(IPC.PAGES_APPROVE, { id: ID, keys: {} })).toMatchObject({ ok: true });
    expect(await call(IPC.PAGES_FILES, { id: ID, request: { op: 'saveAs', suggestedName: 'bills.csv', data: 'a,1' } })).toMatchObject({ ok: true });
    expect(await fs.readFile(saveTo, 'utf8')).toBe('a,1');
  });

  it('an automation is made, run and paused', async () => {
    const job = {
      id: 'weekly', name: 'Weekly check', instruction: 'look', links: [{ kind: 'page', id: ID, name: 'Budget' }], start: { kind: 'button', label: 'Run' },
      model: 'm', subscription: true, tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'both',
      unlisted: { sites: 'never', commands: 'never' }, devices: [], notify: { needs: false, news: false, fails: false }, enabled: true, usage: { dollars: 0, tokens: 0 },
    };
    expect((await call(IPC.AUTOMATIONS_SAVE, { job })).map((j: any) => j.id)).toEqual(['weekly']);
    await call(IPC.AUTOMATIONS_RUN_NOW, { id: 'weekly' });
    await vi.waitFor(async () => expect((await call(IPC.AUTOMATIONS_RUNS, { id: 'weekly' })).length).toBe(1));
    expect(runs).toEqual(['Weekly check']);
    expect((await call(IPC.AUTOMATIONS_SET_ENABLED, { id: 'weekly', enabled: false }))[0].enabled).toBe(false);
    // The page's own button may start only what is linked to it.
    expect(await call(IPC.AUTOMATIONS_PAGE_START, { pageId: 'personal:other', job: 'weekly' })).toMatchObject({ ok: false });
  });

  it('a page is shared as a file and added back', async () => {
    const prep = await call(IPC.PAGESHARE_PREPARE, { pageId: ID });
    expect(prep).toMatchObject({ ok: true });
    saveTo = path.join(root, 'budget.page');
    expect(await call(IPC.PAGESHARE_SAVE_FILE, { prepId: prep.prepId, includeEntries: false })).toMatchObject({ ok: true });
    openFrom = saveTo;
    const chosen = await call(IPC.PAGESHARE_CHOOSE_FILE);
    const seen = await call(IPC.PAGESHARE_INSPECT, { source: { fileToken: chosen.fileToken } });
    expect(seen).toMatchObject({ ok: true, name: 'Budget' });
    const added = await call(IPC.PAGESHARE_ADD, { inspectId: seen.inspectId, mode: 'add' });
    expect(added).toMatchObject({ ok: true });
    const list = await call(IPC.PAGES_LIST);
    expect(list.filter((p: any) => p.name === 'Budget').length).toBeGreaterThanOrEqual(1);
  });
});
