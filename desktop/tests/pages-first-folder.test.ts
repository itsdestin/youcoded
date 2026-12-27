// A project's first Pages/ folder is noticed without a watch on every project, and a dead drive cannot use up the app's
// file-system threads however often it is asked about.
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initPagesService } from '../src/main/pages/pages-service';

let root = ''; let service: ReturnType<typeof initPagesService> | undefined;
afterEach(async () => { vi.restoreAllMocks(); service?.stop(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }); });

it('notices the first Pages folder, and asks a drive that never answers only once', async () => {
  root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-pages-first-')));
  const live = path.join(root, 'live'); const dead = path.join(root, 'dead');
  await fs.promises.mkdir(live);
  const realStat = fs.promises.stat;
  let askedDead = 0;
  vi.spyOn(fs.promises, 'stat').mockImplementation(((p: string, o: any) => {
    if (!String(p).startsWith(dead)) return realStat(p, o);
    askedDead++;
    return new Promise(() => {});
  }) as any);
  service = initPagesService({
    personalRoot: () => null, deviceId: () => null, localFallbackDir: () => root, broadcast: () => {},
    listProjects: async () => [{ name: 'dead', path: dead }, { name: 'live', path: live }],
  } as any);
  const relisted = vi.spyOn(service, 'listAndWatch').mockResolvedValue([]);
  for (let i = 0; i < 20; i++) await service.noticeNewFolders();
  expect(askedDead).toBe(1);
  await fs.promises.mkdir(path.join(live, 'Pages'));
  expect(relisted).not.toHaveBeenCalled();
  await service.noticeNewFolders();
  await vi.waitFor(() => expect(relisted).toHaveBeenCalled());
  expect(askedDead).toBe(1);
});
