// THE REHEARSAL (dry run of the owner's Phase 7 acceptance), on synthetic copies of four devices, updated one at a time, with the in-memory relay: see switchover-rehearsal-kit.ts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rehearsal, seedScenario } from './switchover-rehearsal-kit';
import { summarizeComparison } from '../../src/main/mesh/switchover/inventory';

let R: ReturnType<typeof rehearsal>;
afterEach(async () => { await R?.stopAll(); });

const NAMES = ['Desktop', 'Laptop', 'Tablet', 'Phone'];

/** Four devices each running today's sync; every device has done two ordinary passes, so what GitHub could combine has been combined. */
async function oldWorld(names = NAMES) {
  R = rehearsal(names);
  const ids = seedScenario(R, names);
  for (let i = 0; i < 2; i++) for (const n of names) expect(R.oldSyncPass(n).ok).toBe(true);
  return ids;
}

describe('before anything is switched (what today looks like)', () => {
  it('the inventory tool shows what today\'s sync could and could not combine, in plain classes', async () => {
    const ids = await oldWorld();
    const c = await R.compare('files');
    // shared chats were brought level by today's sync; both sides of the diverged chat were kept; the native chat is on one device only
    expect(c.good).toContain(ids.shared);
    expect(c.good).toContain('claude-code:only-d1');                 // today's sync spread it to every device
    expect(c.diverged.map((d) => d.chatId)).toEqual([ids.diverged]);
    expect(c.missing.map((m) => m.chatId)).toEqual(['native:native-1']);
    expect(R.gh.conflicts.length).toBeGreaterThan(0);
    expect(summarizeComparison(c)).toContain('Not yet');
  });
});

describe('switching one device at a time', () => {
  it('each update: last sync, old sync off for good, chats imported, never both running; devices not yet updated carry on with old sync; no chat file is touched', async () => {
    const ids = await oldWorld();
    const before = await R.inventories();
    const filesBefore = JSON.stringify(before.map((i) => i.chats.map((c) => [c.chatId, c.files.map((f) => f.hash)])));
    let switched = 0;
    const late: Array<{ id: string; after: string }> = [];
    for (const n of NAMES) {
      await R.switchDevice(n); switched++;
      const d = R.devs[n];
      expect(d.driver.state().phase).toBe('mesh');
      expect(R.running(n)).toEqual({ oldPull: false, mesh: true });
      // a chat reaches GitHub from someone else after this device switched: the devices not yet updated still pull it, this one and the ones switched before it never do
      const id = `late-${n}`; R.gh.main.set(id, { proj: 'proj', lines: [Buffer.from('{"type":"user"}\n')] }); late.push({ id, after: n });
      for (const m of NAMES.slice(switched)) { expect(R.running(m)).toEqual({ oldPull: true, mesh: false }); expect(R.oldSyncPass(m).ok).toBe(true); }
      // every chat the device had is still a file, unchanged
      const inv = (await R.inventories([n]))[0];
      const was = before.find((b) => b.device === n)!;
      for (const c of was.chats) expect(inv.chats.find((x) => x.chatId === c.chatId)?.files.map((f) => f.hash), `${n} ${c.chatId}`).toEqual(c.files.map((f) => f.hash));
    }
    for (const { id, after } of late) for (const [i, n] of NAMES.entries()) {
      const has = fs.existsSync(path.join(R.devs[n].home, '.claude', 'projects', 'proj', `${id}.jsonl`));
      expect(has, `${n} and the chat that reached GitHub after ${after} switched`).toBe(i > NAMES.indexOf(after));
    }
    void filesBefore; void ids;
  }, 120_000);

  it('the Mesh holds every chat of the device it came from, exactly once per device, including the chat only today\'s sync still held', async () => {
    await oldWorld();
    await R.switchDevice('Desktop');
    const inv = (await R.inventories(['Desktop']))[0];
    const gone = inv.chats.find((c) => c.chatId === 'claude-code:gone')!;
    expect(gone.files).toHaveLength(0); expect(gone.mirror).toHaveLength(1);
    expect(gone.mesh!.versions).toHaveLength(1);                                // taken in from today's sync copy
    expect(gone.mesh!.versions[0].hash).toBe(gone.mirror[0].hash);
    for (const c of inv.chats) if (c.files.length || c.mirror.length) expect(c.mesh?.versions.length, c.chatId).toBe(1);   // each chat exactly once on the device that held it
  }, 60_000);
});

describe('a device that had GitHub sync on', () => {
  it('a chat that exists only on GitHub is pulled by the last sync and then imported; a device not yet updated keeps its two-way sync on main, loses nothing, and its chats are imported when it updates', async () => {
    R = rehearsal(['Desktop', 'Laptop']);
    seedScenario(R, ['Desktop', 'Laptop']);
    for (let i = 0; i < 2; i++) for (const n of ['Desktop', 'Laptop']) expect(R.oldSyncPass(n).ok).toBe(true);
    // a chat only GitHub has (written from a third computer that has since gone away)
    const onlyOnGithub = [Buffer.from('{"type":"user","message":"only on github"}\n')];
    R.gh.main.set('github-only', { proj: 'proj', lines: onlyOnGithub });
    expect(fs.existsSync(path.join(R.devs.Desktop.home, '.claude', 'projects', 'proj', 'github-only.jsonl'))).toBe(false);
    await R.switchDevice('Desktop');
    expect(R.devs.Desktop.driver.state().phase).toBe('mesh');
    const inv = (await R.inventories(['Desktop']))[0];
    const c = inv.chats.find((x) => x.chatId === 'claude-code:github-only')!;
    expect(c.mesh?.versions, 'the chat only GitHub had is in the Mesh').toHaveLength(1);
    // the not-yet-updated Laptop still syncs two-way on main: it pulls, pushes, and the switched Desktop's backup never touches main
    const mainBefore = [...R.gh.main.keys()].sort().join();
    const laterChat = [Buffer.from('{"type":"user","message":"laptop writes more"}\n')];
    R.putChat('Laptop', 'laptop-new', laterChat);
    expect(R.oldSyncPass('Laptop').ok).toBe(true);
    expect(R.laneBranchPush('Desktop').ok).toBe(true);
    expect([...R.gh.main.keys()].sort().join()).toBe(`${mainBefore},laptop-new`.split(',').sort().join());   // only the Laptop added to main
    expect(R.gh.backups.size).toBe(1);
    // the Laptop updates later: its own import brings every chat it holds, the one from GitHub and its own
    await R.switchDevice('Laptop');
    const inv2 = (await R.inventories(['Laptop']))[0];
    for (const id of ['claude-code:github-only', 'claude-code:laptop-new']) expect(inv2.chats.find((x) => x.chatId === id)?.mesh?.versions, id).toHaveLength(1);
  }, 120_000);
});

describe('after all four are updated and paired', () => {
  it('the Mesh on every device holds every chat (nothing missing), and chats only one device had are good', async () => {
    await oldWorld();
    for (const n of NAMES) await R.switchDevice(n);
    await R.W.until(() => R.meshSettled(), 'every device holds every version of every chat', 600_000, 1_000);
    // WHY also wait for the combining: lines arriving is not the same moment as the verdicts folding identical copies into one chat (a transient double made this test flaky)
    await R.W.until(async () => (await R.compare('mesh')).duplicate.length === 0, 'identical copies combined into one chat on every device', 600_000, 1_000);
    const c = await R.compare('mesh');
    expect(c.missing).toEqual([]);
    if (process.env.MESH_REPORT) fs.appendFileSync(process.env.MESH_REPORT, summarizeComparison(c) + '\n');
    expect(c.good).toContain('native:native-1');                    // a chat only one device held: once on every device
    expect(c.unreadable).toEqual([]); expect(c.diverged).toEqual([]);
    // the chat several devices already held with the SAME content is combined (one chat, once per device); the only chat not "good" is the one whose content differs between devices
    const notGood = new Set([...c.duplicate.map((x) => x.chatId), ...c.secondVersions.map((x) => x.chatId)]);
    expect([...notGood].sort()).toEqual(['claude-code:diverged']);
    expect(c.secondVersions.map((x) => x.chatId)).toContain('claude-code:diverged');   // different content on two devices: listed as second versions, as the design says to
  }, 900_000);

  // THE ACCEPTANCE. By the design (2.7 "Versions") a chat whose copies genuinely DIFFER between devices is never merged: it is listed ONCE, with its second version(s) shown under it.
  // So the true statement is: on every device every chat is listed exactly once (nothing missing, nothing twice, nothing unreadable), and the only chat with a second version under it
  // is the one whose copies really differ. (The older wording "the inventory is clean" was false for that chat by design, which is why this test used to be marked `fails`.)
  it('ACCEPTANCE: every chat is listed exactly once on every device; a chat whose copies genuinely differ is listed once with its second version shown under it', async () => {
    await oldWorld();
    for (const n of NAMES) await R.switchDevice(n);
    await R.W.until(() => R.meshSettled(), 'every device holds every version of every chat', 600_000, 1_000);
    // WHY wait for the combining as well: all the lines arriving is not the same moment as every device having written and received the verdicts that fold identical copies into one chat
    // (the second "holds every chat" test above reads the same numbers and so can see a transient double). Combining is eventual; it either happens or this wait names it.
    await R.W.until(async () => (await R.compare('mesh')).duplicate.length === 0, 'identical copies combined into one chat on every device', 600_000, 1_000);
    const c = await R.compare('mesh');
    expect(c.missing, summarizeComparison(c)).toEqual([]);
    expect(c.unreadable).toEqual([]); expect(c.diverged).toEqual([]);
    expect(c.duplicate, 'a chat listed twice with identical content').toEqual([]);
    // the one chat with genuinely different copies: once per device, with a second version under it
    expect(c.secondVersions.map((x) => x.chatId)).toEqual(NAMES.map(() => 'claude-code:diverged'));
    expect(new Set(c.secondVersions.map((x) => x.device)).size).toBe(NAMES.length);
    expect(c.secondVersions.every((x) => x.versions >= 2)).toBe(true);
    expect(c.good.length).toBeGreaterThan(0);
    // and the chat LIST itself (what the owner will see): one row per chat on every device; only the diverged chat has more than one version under it
    for (const n of NAMES) {
      const rows = await R.devs[n].svc!.chats();
      const ids = rows.map((r) => r.chatId);
      expect(new Set(ids).size, `${n}: a chat listed twice`).toBe(ids.length);
      for (const r of rows) if (r.chatId !== 'claude-code:diverged') expect(r.versions.length, `${n} ${r.chatId}`).toBe(1);
      expect(rows.find((r) => r.chatId === 'claude-code:diverged')!.versions.length, `${n} diverged`).toBeGreaterThanOrEqual(2);
    }
  }, 900_000);
});

describe('the edges of the switch', () => {
  it('a failed last sync keeps the device on old sync and says why; the next start tries again and then switches', async () => {
    await oldWorld(['Desktop', 'Laptop']);
    R.gh.failPushes = 1;
    await R.switchDevice('Desktop');
    const d = R.devs.Desktop;
    expect(d.driver.state()).toMatchObject({ phase: 'old', lastSyncFailure: 'the push was refused' });
    expect(R.running('Desktop')).toEqual({ oldPull: true, mesh: false });          // still on today's sync; the Mesh never started
    expect(d.svc).toBeNull();
    await d.driver.dispatch({ type: 'update-arrived' });                              // the next start of the updated app
    expect(d.driver.state().phase).toBe('mesh');
  }, 60_000);

  it('a device updated but not paired yet: its chats cannot go into a set that does not exist yet, so the import waits, says so by name, and finishes once the owner pairs it', async () => {
    await oldWorld(['Desktop', 'Laptop']);
    await R.switchDevice('Desktop');                                                   // the first device makes its set of one
    R.knobs.pairOnSwitch = false;
    await R.switchDevice('Laptop');
    const l = R.devs.Laptop;
    expect(l.driver.state()).toMatchObject({ phase: 'importing', stuck: expect.stringContaining('not paired') });
    expect(R.running('Laptop')).toEqual({ oldPull: false, mesh: true });             // old sync is already off: it never runs beside the Mesh
    await R.pair('Laptop');                                                           // the owner pairs it
    await l.driver.retry();
    expect(l.driver.state()).toMatchObject({ phase: 'mesh', stuck: null });
  }, 60_000);
});

describe('rollback, rehearsed', () => {
  it('every device goes back to exactly the old behaviour; every chat is still there and no chat got shorter; old sync resumes and the devices still agree', async () => {
    const names = ['Desktop', 'Laptop', 'Tablet'];
    await oldWorld(names);
    const before = await R.inventories(names);
    const sizeBefore = new Map<string, number>();
    for (const inv of before) for (const c of inv.chats) sizeBefore.set(`${inv.device}|${c.chatId}`, Math.max(0, ...[...c.files, ...c.mirror].map((x) => x.lines)));
    for (const n of names) await R.switchDevice(n);
    await R.W.until(() => R.meshSettled(names), 'settled', 600_000, 1_000);
    // some new work on the Mesh before the rollback: a chat grows on one device
    const d = R.devs.Desktop; const file = path.join(d.home, '.claude', 'projects', 'proj', 'shared.jsonl');
    const grown = Buffer.concat([fs.readFileSync(file), Buffer.from('{"type":"user","message":{"role":"user","content":"after the switch"}}\n')]);
    fs.writeFileSync(file, grown); await d.svc!.chatFeedPoke();

    for (const n of names) {
      await R.rollbackDevice(n);
      expect(R.devs[n].driver.state().phase).toBe('rolled-back');
      expect(R.running(n)).toEqual({ oldPull: true, mesh: false });                  // exactly the old behaviour
    }
    // today's sync copy on every device now holds every chat, at least as long as before, and the chat that grew on the Mesh
    const after = await R.inventories(names);
    for (const inv of after) for (const [key, was] of sizeBefore) {
      if (!key.startsWith(inv.device + '|')) continue;
      const c = inv.chats.find((x) => `${inv.device}|${x.chatId}` === key)!;
      expect(Math.max(0, ...[...c.files, ...c.mirror].map((x) => x.lines)), key).toBeGreaterThanOrEqual(was);
    }
    // the chat both Desktop and others continued differently went back under the old conflict name, never over a file
    expect(fs.readdirSync(path.join(d.home, 'YouCoded', 'Personal', 'Conversations', 'claude', 'transcripts', 'project')).some((n) => /^diverged \(from Desktop, /.test(n))).toBe(true);
    const deskMirror = path.join(d.home, 'YouCoded', 'Personal', 'Conversations', 'claude', 'transcripts', 'project', 'shared.jsonl');
    expect(fs.readFileSync(deskMirror).includes('after the switch')).toBe(true);
    // the old sync resumes: two passes on every device and nothing is lost or made shorter
    for (let i = 0; i < 2; i++) for (const n of names) expect(R.oldSyncPass(n).ok).toBe(true);
    const resumed = await R.compare('files', names);
    expect(resumed.missing.map((m) => m.chatId)).toEqual(['native:native-1']);       // the native chat was never synced by today's sync
    expect(resumed.unreadable).toEqual([]);
    // nothing the old system held was made shorter by the whole round trip (the working chat files never shrank either)
    for (const inv of await R.inventories(names)) for (const [key, was] of sizeBefore) {
      if (!key.startsWith(inv.device + '|')) continue;
      const c = inv.chats.find((x) => `${inv.device}|${x.chatId}` === key)!;
      expect(Math.max(0, ...[...c.files, ...c.mirror].map((x) => x.lines)), key).toBeGreaterThanOrEqual(was);
    }
  }, 300_000);
});
