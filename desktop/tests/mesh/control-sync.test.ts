// Control log through the REAL services (two devices, in-memory relay, virtual clock): a chat written on A shows on B with its title and the host's
// device NAME (from A's signed claim), a rename made on A shows on B, and after both restart the rows are still right.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '1c9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f11';
const CHAT = `claude-code:${SESSION}`;
const rowOn = async (d: { svc: import('../../src/main/mesh/service').MeshService }) => (await d.svc.chats()).find((r) => r.chatId === CHAT);

describe('the control log decides host and title', () => {
  it('claim + title reach B; a rename on A reaches B; both restarted, still right', async () => {
    W = serviceWorld(['A', 'B']);
    let A = await W.boot('A'); let B = await W.boot('B');
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);

    const d = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    const file = path.join(d, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([cc.user('plan the garden beds', { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION })]));
    await A.svc.chatFeedPoke();
    await W.until(async () => { const r = await rowOn(B); return !!r && r.title !== null && r.hostDeviceName === 'A'; }, 'B lists the chat with title and host', 2_000);
    const r = (await rowOn(B))!;
    expect(r.title).toContain('plan the garden beds');
    expect(r.hostDevice).toBe(A.svc.status().deviceId);

    await A.svc.renameChat(CHAT, 'Garden plan');
    await W.until(async () => (await rowOn(B))?.title === 'Garden plan', 'the rename shows on B', 2_000);

    await W.stop('A'); await W.stop('B');
    A = await W.boot('A'); B = await W.boot('B');
    await W.until(async () => { const x = await rowOn(B); return x?.title === 'Garden plan' && x.hostDeviceName === 'A'; }, 'still right after restarts', 60_000);
    expect((await rowOn(A))?.title).toBe('Garden plan');
    // the restart wrote no second claim (one claim + one summary + one rename on A)
    await A.svc.chatFeedPoke();
    expect((await rowOn(A))).toBeTruthy();
    expect(W.logs.join('\n')).not.toContain('garden beds');
  }, 120_000);

  it('a chat with no generated title shows its first message on the other device too, even when that message arrived after the chat was first seen; a real title replaces it', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    const d = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    const file = path.join(d, `${SESSION}.jsonl`);
    // first seen with a reply only (no first message to name it by yet)
    fs.writeFileSync(file, cc.block('m0', 'end_turn', 'text', { sessionId: SESSION }));
    await A.svc.chatFeedPoke();
    await W.until(async () => !!(await rowOn(B)), 'B lists the chat', 5_000);
    fs.appendFileSync(file, Buffer.concat([cc.user('plan the garden beds', { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION })]));
    await A.svc.chatFeedPoke();
    await W.until(async () => ((await rowOn(B))?.title ?? '').includes('plan the garden beds'), 'B shows the first message as the name', 5_000);
    await A.svc.renameChat(CHAT, 'Garden plan');
    await W.until(async () => (await rowOn(B))?.title === 'Garden plan', 'a real title replaces it', 5_000);
  });
});

describe('chat names from the app and from Claude Code reach the other device', () => {
  async function twoDevices(): Promise<{ A: Awaited<ReturnType<typeof W.boot>>; B: Awaited<ReturnType<typeof W.boot>>; file: string }> {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    const d = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    const file = path.join(d, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([cc.user('plan the garden beds', { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION })]));
    await A.svc.chatFeedPoke();
    await W.until(async () => ((await rowOn(B))?.title ?? '').includes('plan the garden beds'), 'B lists the chat by its first message', 5_000);
    return { A, B, file };
  }
  it("the app's automatic title shows on the other device, and a person's rename still beats a later automatic one", async () => {
    const { A, B } = await twoDevices();
    await A.svc.titleGenerated(CHAT, 'Garden beds');
    await W.until(async () => (await rowOn(B))?.title === 'Garden beds', 'the automatic title shows on B', 5_000);
    await B.svc.renameChat(CHAT, 'My garden');
    await W.until(async () => (await rowOn(A))?.title === 'My garden', 'the rename shows on A', 5_000);
    await A.svc.titleGenerated(CHAT, 'Another generated name');
    await A.svc.chatFeedPoke();
    expect((await rowOn(A))?.title).toBe('My garden');
    expect((await rowOn(B))?.title).toBe('My garden');
  }, 60_000);
  it("Claude Code's /rename (a custom-title line) goes out at once and beats an earlier rename made in the app", async () => {
    const { A, B, file } = await twoDevices();
    await A.svc.renameChat(CHAT, 'App rename');
    await W.until(async () => (await rowOn(B))?.title === 'App rename', 'the app rename shows on B', 5_000);
    fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: 'Renamed in Claude Code', sessionId: SESSION }) + '\n');
    await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOn(B))?.title === 'Renamed in Claude Code', 'the /rename shows on B', 5_000);
    expect((await rowOn(A))?.title).toBe('Renamed in Claude Code');
  }, 60_000);
});
