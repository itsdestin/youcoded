// Item 6: after a verified copy, "Continue here" for the chat is an ordinary one (no talk-only), and it resumes the chat at THIS device's place for the project.
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../../src/main/mesh/devices-ui';
import { projectFolderIsHere } from '../../../src/main/mesh/project-here';
import { CHAT, jobRig } from './fetch-rig';
import { Presses } from '../../../src/main/mesh/presses';

describe('Continue here after the project was copied', () => {
  it('is refused as project-missing before, and succeeds as a normal continue (not talk-only) after, resuming at the copied place', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'hello');
    // this device's view of "is the folder the chat records here": the recorded path is the other device's, so it is not here until it is mapped to the copy
    const here = async (p: string): Promise<boolean> => p !== r.folderA && projectFolderIsHere(p);
    const takeOver = vi.fn(async () => 'entry'); const startChatHere = vi.fn(async () => true);
    const row = { chatId: CHAT, runtime: 'native', title: 'T', project: r.folderA, model: null, lastUsedMs: 1, hostDevice: 'bb'.repeat(16), hostDeviceName: 'Desktop', behindBy: 0, waiting: 0, versions: [{ version: 'v1', writer: 'bb'.repeat(16), writerName: 'Desktop', mine: false, lines: 1, conversationLines: 1, replyEnds: 1, state: 'in-sync', behindBy: 0, waiting: 0, stored: 'here', bytes: 1, heldBy: ['bb'.repeat(16)] }], state: 'ok', lines: 1, deleted: false, logicalVersions: [] };
    const svc = {
      presses: new Presses(), inSet: () => true, removedHere: () => false, roster: { activeDevices: () => [{ deviceId: Buffer.from('aa'.repeat(16), 'hex'), name: 'Laptop' }, { deviceId: Buffer.from('bb'.repeat(16), 'hex'), name: 'Desktop' }] },
      devicesOnline: async () => [] /* the other device is off: this one takes the chat over */, status: () => ({ deviceId: 'aa'.repeat(16) }), chats: async () => [row], chatList: async () => [row], leftoverSessionsOf: () => [], hideableLeftoversOf: async () => [], unreadableLeftoversOf: async () => [], chatNotSent: () => false, placedSessionOf: () => null, hasChatFile: () => true, startChatHere, talkOnlyPreflight: async () => null, moveChatTo: async () => ({ ok: true }),
      takeOver, hostStatus: () => ({ outcome: 'placed' }), bindingHere: async () => ({ state: 'unknown' }),
      projectIsHereFor: async (x: string) => here(await r.ids.resolve(x)), localProjectFolder: (x: string) => r.ids.resolve(x), projectAnswered: async () => false, noteProjectAnswered: async () => undefined, projectNeedsSync: async () => false,
    };
    const ui = new MeshDevicesUi(svc as never);
    expect(await ui.continueHere({ chatId: CHAT })).toEqual({ ok: false, failure: { reason: 'project-missing' } });
    expect(takeOver).not.toHaveBeenCalled();
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    const done = r.events.find((e) => e.type === 'done') as { folder: string } | undefined; expect(done).toBeTruthy();
    const res = await ui.continueHere({ chatId: CHAT });
    expect(res).toMatchObject({ ok: true, sessionId: 'chat-one' });
    expect((res as { started?: true }).started).toBeUndefined();            // an ordinary resume, not the talk-only start
    expect((res as { resume?: { projectPath: string } }).resume?.projectPath).toBe(done!.folder);
    expect(path.isAbsolute(done!.folder)).toBe(true);
    expect(takeOver).toHaveBeenCalledTimes(1); expect(startChatHere).not.toHaveBeenCalled();
  }, 30000);
});
