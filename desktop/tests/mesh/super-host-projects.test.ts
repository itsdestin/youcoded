// A super-host holds everything (owner): through the REAL services, it copies another device's shared project by itself, with no chat
// and nobody pressing anything; a folder already in the way is left alone and named; an ordinary device copies nothing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { destinationFor } from '../../src/main/mesh/files/fetch-place';
import { failureFromJoin } from '../../src/main/mesh/devices-ui';
import { WHY_NOT_PAIRED } from '../../src/main/headless/superhost-pair';
import { failureWords } from '../../src/renderer/components/mesh/mesh-words';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
let homeA = ''; let folderA = ''; let name = '';
beforeEach(() => { homeA = tmp('homeA-'); name = `proj-${crypto.randomBytes(4).toString('hex')}`; folderA = path.join(homeA, name); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n'); });

async function setup(superHost: boolean) {
  W = serviceWorld(['A', 'B'], { files: true });
  const A = await W.boot('A', { homeFolder: homeA, keeperPath: true });
  // WHY the seam on B: the two devices share one disk, so "the folder is not here" is told by B's own seam
  const B = await W.boot('B', { keeper: superHost, keeperPath: true, homeFolder: os.homedir(), projectIsHere: async (p) => !p.startsWith(homeA) && fs.existsSync(p) });
  const online = [B.svc.status().deviceId]; (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => online;
  const onA = [A.svc.status().deviceId]; (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => onA;
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  return { A, B };
}
const dest = () => destinationFor(folderA, homeA, os.homedir(), name);
const wait = (cond: () => boolean, what: string) => vi.waitFor(async () => { await W.until(cond, what, 30_000, 1_000); }, { timeout: 120_000, interval: 300 });

describe('a super-host copies every shared project by itself', () => {
  it('a project with no chat arrives in the default place and stays synced', async () => {
    const { A, B } = await setup(true);
    await A.svc.shareFolder(folderA);
    await wait(() => B.svc.projectShared(dest()), 'the super-host has the project');
    expect(fs.readFileSync(path.join(dest(), 'a.txt'), 'utf8')).toBe('from A\n');
    expect(B.svc.superHostWaitingProjects()).toEqual([]);
  });

  it('a folder already there is not touched, and the project is named as waiting', async () => {
    fs.mkdirSync(dest(), { recursive: true }); fs.writeFileSync(path.join(dest(), 'mine.txt'), 'mine\n');
    const { A, B } = await setup(true);
    await A.svc.shareFolder(folderA);
    await wait(() => B.svc.superHostWaitingProjects().length === 1, 'it waits');
    const waiting = [{ name, reason: 'destination-exists', from: A.svc.selfName() }];
    expect(B.svc.superHostWaitingProjects()).toEqual(waiting);
    // and the other device reads the same, so its card for the super-host can show it
    await W.until(async () => ((await A.svc.superHostStatus())?.waiting.length ?? 0) === 1, 'the other device hears of it', 120_000);
    expect(await A.svc.superHostStatus()).toEqual({ restartRefused: false, waiting });
    expect(fs.readdirSync(dest())).toEqual(['mine.txt']);
    expect(B.svc.projectShared(dest())).toBe(false);
  });

  it('a device that is not the super-host copies nothing', async () => {
    const { A, B } = await setup(false);
    await A.svc.shareFolder(folderA);
    await W.until(() => false, 'three minutes pass', 180_000).catch(() => undefined /* expected */);
    expect(fs.existsSync(dest())).toBe(false);
    expect(B.svc.superHostWaitingProjects()).toEqual([]);
  });
});

describe('the terminal says a failed pairing in the Devices screen\'s words', () => {
  it('each engine word prints the sentence the screen shows for it', () => {
    for (const [word, sentence] of Object.entries(WHY_NOT_PAIRED)) expect(failureWords(failureFromJoin(word))).toEqual({ message: sentence });
  });
});
