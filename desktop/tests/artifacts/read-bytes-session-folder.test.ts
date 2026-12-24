// A picture, PDF or Office file in a chat's own folder opens on the computer even when that folder is in no saved
// project, as its text files already do. A paired screen may see any file but the private ones (card #112); with no
// chat folder and no paired screen, the read is still refused.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artifactsChannels } from '../../src/main/ipc/artifacts';
import { docCommentsChannels } from '../../src/main/ipc/doc-comments';
import { authorizeBytesRead } from '../../src/main/artifacts/read-service';
import { IPC } from '../../src/shared/backend-contract';

let chatFolder: string;
beforeEach(() => { chatFolder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-chat-folder-'))); });
afterEach(() => { fs.rmSync(chatFolder, { recursive: true, force: true }); });

const handler = (table: readonly { name: string }[], name: string) => (table.find((c) => c.name === name) as any).handler;
const computer = () => ({ door: 'desktop', desktop: { sendToWindows: vi.fn(), sessionRoots: () => [chatFolder] }, runtime: { sessionState: { sessionIdMap: new Map() } } });
const phone = () => ({ door: 'remote', remote: { sessionRoots: () => [chatFolder] }, runtime: { sessionState: { sessionIdMap: new Map() } } });
const write = (name: string) => { const p = path.join(chatFolder, name); fs.writeFileSync(p, 'bytes'); return p; };
const read = (p: string, ctx: unknown) => handler(artifactsChannels, IPC.ARTIFACTS_READ_BINARY)({ absolutePath: p }, ctx);

describe('bytes of a file in the chat\'s own folder', () => {
  it('open on the computer', async () => {
    expect((await read(write('chart.png'), computer())).ok).toBe(true);
  });

  it('open on a paired screen, and are still refused where no chat folder is passed', async () => {
    const p = write('chart.png');
    expect((await read(p, phone())).ok).toBe(true);
    expect(await authorizeBytesRead(p)).toEqual({ ok: false, error: 'not-allowed' });
  });

  it('never include a private file', async () => {
    expect(await read(write('.env'), computer())).toEqual({ ok: false, error: 'not-allowed' });
    expect((await read(write('.env'), phone())).ok).toBe(false);
  });

  it('can have a Word file\'s comments listed on the computer only', async () => {
    const p = write('letter.docx');
    const list = (ctx: unknown) => handler(docCommentsChannels, IPC.DOC_COMMENTS_LIST)({ path: p }, ctx);
    expect((await list(computer())).error).not.toBe('path-not-tracked');
    expect((await list(phone())).error).toBe('path-not-tracked');
  });
});
