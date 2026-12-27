// "Synced" is not shown while a big file is still on its way to the other computer, although both histories already agree.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import type { MeshProject } from '../../src/main/mesh/files/project';
import { MeshFilesTransport } from '../../src/main/mesh/files/transport';
import { KIND_LARGE_PIECE } from '../../src/main/mesh/files/wire';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
let real: typeof MeshFilesTransport.prototype.handleFrame | undefined;
afterEach(async () => { if (real) MeshFilesTransport.prototype.handleFrame = real; await W?.stopAll(); });

describe('a big file still on its way', () => {
  it('the computer that has it says Waiting until the other has it, then Synced', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const D: Record<string, SDev> = {}; const S: Record<string, SyncSpace> = {}; const P: Record<string, MeshProject> = {};
    for (const n of ['A', 'B']) D[n] = await W.boot(n);
    await D.A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => ['A', 'B'].every((n) => D[n].svc.status().rosterCount >= 3), 'all know all', 120_000);
    for (const n of ['A', 'B']) { const root = path.join(tmp(`big-${n}-`), 'work'); fs.mkdirSync(root, { recursive: true }); S[n] = { id: 'project:p1', kind: 'project', root }; }
    fs.writeFileSync(path.join(S.A.root, 'start.txt'), 'start\n');
    for (const n of ['A', 'B']) P[n] = await D[n].svc.registerProject(S[n], 'p1');
    const rounds = async (): Promise<void> => { for (const n of ['A', 'B']) await P[n].pump(); await W.elapse(1_000, 500); };
    const waiting = async (): Promise<number> => (await D.A.svc.waitingProjects()).length;
    await W.until(async () => { await rounds(); return fs.existsSync(path.join(S.B.root, 'start.txt')) && (await waiting()) === 0; }, 'the start arrives', 120_000);
    // the pieces of the big file are held back, its note is not
    real = MeshFilesTransport.prototype.handleFrame; const give = real; let hold = true;
    MeshFilesTransport.prototype.handleFrame = async function (this: MeshFilesTransport, f) { if (hold && f.header.kind === KIND_LARGE_PIECE) return; return give.call(this, f); };
    const big = randomBytes(30 * 1024 * 1024);
    fs.writeFileSync(path.join(S.A.root, 'v.bin'), big);
    await W.until(async () => { await rounds(); return (await P.B.head()) === (await P.A.head()) && (await P.B.largeWanted()).length === 1; }, 'B knows of it and lacks it', 180_000);
    for (let i = 0; i < 5; i++) await rounds();
    expect(await waiting()).toBe(1);
    hold = false;
    await W.until(async () => { await rounds(); return fs.existsSync(path.join(S.B.root, 'v.bin')) && (await waiting()) === 0; }, 'it arrives and both say Synced', 600_000);
  }, 900_000);
});
