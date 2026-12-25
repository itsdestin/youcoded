// Office's channels in the table (main/ipc/office.ts): one entry each, and the modules that serve them
// (registered through `officeIpc`) get the same positional arguments and window they got from ipcMain before the move.
import { describe, it, expect, vi } from 'vitest';
import { CHANNEL_TABLE, findChannel, serveRemoteChannel } from '../src/main/ipc/channel-table';
import { officeIpc } from '../src/main/ipc/office';

const office = CHANNEL_TABLE.filter((d) => d.name.startsWith('office:'));
const ctx = (extra: any = {}): any => ({ door: 'desktop', runtime: null, broadcast: vi.fn(), sender: { id: 7 }, ...extra });

describe('the office:* channels', () => {
  it('are the eighteen Office channels; a phone may only open, edit and close a file, and the rest are refused before any handler runs', async () => {
    expect(office.map((d) => d.name).sort()).toEqual([
      'office:close', 'office:comments-answer', 'office:comments-changed', 'office:create', 'office:dismiss', 'office:duplicate', 'office:forget-recent', 'office:invoke',
      'office:journal-done', 'office:open', 'office:other-unsaved', 'office:pick', 'office:proceed', 'office:rename', 'office:restore',
      'office:save-copy', 'office:status', 'office:versions',
    ]);
    expect(office.filter((d) => !d.desktopOnly).map((d) => d.name).sort()).toEqual(['office:close', 'office:comments-answer', 'office:comments-changed', 'office:invoke', 'office:open', 'office:status']);
    const handler = vi.fn(); officeIpc.removeHandler('office:rename'); officeIpc.handle('office:rename', handler);
    expect(await serveRemoteChannel(findChannel('office:rename')!, { path: '/x.docx', newName: 'y.docx' }, { door: 'remote', runtime: null, broadcast: vi.fn() } as any))
      .toEqual({ reply: true, payload: { ok: false, error: "This feature isn't available over remote access yet (office:rename).", unsupported: true } });
    expect(handler).not.toHaveBeenCalled();
  });

  describe('from a phone', () => {
    const phone = { id: -1 };
    const doors = { ready: vi.fn(async () => ({ port: 9920, base: '/e1' })), open: vi.fn(async (): Promise<{ port: number; base: string; key: string } | null> => ({ port: 9920, base: '/e1', key: 'k' })) };
    const remote = { door: 'remote', runtime: null, broadcast: vi.fn(), remote: { office: () => ({ sender: phone, doors, device: 'd', peer: '100.64.0.9' }) } } as any;
    const serve = (name: string, payload: unknown) => serveRemoteChannel(findChannel(name)!, payload as any, remote);
    const hear = (name: string, answer: unknown) => { const h = vi.fn(async () => answer); officeIpc.removeHandler(name); officeIpc.handle(name, h); return h; };

    it('opens a file as a window of its own, with the address its editor is served at', async () => {
      const h = hear('office:open', { ok: true, token: 't', origin: 'office://t' });
      expect(await serve('office:open', { path: '/work/Plan.docx' })).toMatchObject({ payload: { ok: true, phone: { port: 9920, key: 'k' } } });
      expect(h).toHaveBeenCalledWith({ sender: phone }, '/work/Plan.docx');
      expect(doors.open).toHaveBeenCalledWith({ token: 't', file: '/work/Plan.docx', device: 'd', peer: '100.64.0.9' });
    });

    it('gives the document back when no port is free, rather than leave it open unseen', async () => {
      hear('office:open', { ok: true, token: 't', origin: 'office://t' });
      const close = hear('office:close', undefined);
      doors.open.mockResolvedValueOnce(null);
      expect(await serve('office:open', { path: '/work/Plan.docx' })).toMatchObject({ payload: { ok: false } });
      expect(close).toHaveBeenCalledWith({ sender: phone }, 't');
    });

    it('learns whether Office is here, not which files were last opened on the computer', async () => {
      hear('office:status', { available: true, recent: [{ path: '/work/Pay.xlsx' }], project: { name: 'work', files: [] } });
      expect(await serve('office:status', { projectRoot: null })).toMatchObject({ payload: { available: true, recent: [], project: null, phone: { port: 9920, base: '/e1' } } });
    });

    it('never opens a password or key file', async () => {
      const h = hear('office:open', { ok: true });
      expect(await serve('office:open', { path: `${process.env.HOME}/.ssh/id_rsa` })).toMatchObject({ payload: { ok: false } });
      expect(h).not.toHaveBeenCalled();
    });

    it('is refused anything that opens a dialog on the computer', async () => {
      const h = hear('office:invoke', 'ok');
      for (const cmd of ['open_dialog', 'save_dialog', 'save_file_as', 'print_document']) await serve('office:invoke', { token: 't', cmd, args: {} }).catch(() => {});
      expect(h).not.toHaveBeenCalled();
      await serve('office:invoke', { token: 't', cmd: 'save_file', args: {} });
      expect(h).toHaveBeenCalledTimes(1);
    });
  });

  it('a request reaches the module that registered it with the calling window and the old positional arguments', async () => {
    const seen: unknown[][] = [];
    officeIpc.removeHandler('office:restore'); officeIpc.handle('office:restore', (e, ...args) => { seen.push([e.sender.id, ...args]); return { ok: true }; });
    expect(await findChannel('office:restore')!.handler({ path: '/a.docx', versionId: 'v1' }, ctx())).toEqual({ ok: true });
    officeIpc.removeHandler('office:save-copy'); officeIpc.handle('office:save-copy', (e, ...args) => { seen.push([e.sender.id, ...args]); return { ok: true, possible: true }; });
    await findChannel('office:save-copy')!.handler({ token: 't', mode: 'check', data: undefined }, ctx());
    officeIpc.removeHandler('office:rename'); officeIpc.handle('office:rename', (e, ...args) => { seen.push([e.sender.id, ...args]); return { ok: true }; });
    await findChannel('office:rename')!.handler({ path: '/a.docx', newName: 'b.docx' }, ctx());
    expect(seen).toEqual([[7, '/a.docx', 'v1'], [7, 't', 'check', undefined], [7, '/a.docx', 'b.docx']]);
  });

  it('a request before Office registered answers with an error, as an unregistered ipcMain.handle did', async () => {
    officeIpc.removeHandler('office:status');
    await expect(Promise.resolve(findChannel('office:status')!.handler({ projectRoot: null }, ctx()))).rejects.toThrow(/not ready/);
  });

  it('a window\'s message reaches every listener, and a listener that was removed hears nothing', () => {
    const a = vi.fn(); const b = vi.fn();
    officeIpc.on('office:comments-answer', a); officeIpc.on('office:comments-answer', b);
    findChannel('office:comments-answer')!.handler({ id: 'i', result: { ok: true }, token: 't' }, ctx());
    officeIpc.off('office:comments-answer', b);
    findChannel('office:comments-answer')!.handler({ id: 'j', result: 1, token: 't' }, ctx());
    expect(a.mock.calls.map((c) => [c[0].sender.id, ...c.slice(1)])).toEqual([[7, 'i', { ok: true }, 't'], [7, 'j', 1, 't']]);
    expect(b).toHaveBeenCalledTimes(1);
    officeIpc.off('office:comments-answer', a);
  });

  it('refuses a channel the table does not declare, one declared as the other kind, and a second handler for the same channel', () => {
    expect(() => officeIpc.handle('office:nope', vi.fn())).toThrow(/not an Office 'handle' channel/);
    expect(() => officeIpc.on('office:nope', vi.fn())).toThrow(/not an Office 'on' channel/);
    expect(() => officeIpc.on('office:open', vi.fn())).toThrow(/not an Office 'on' channel/);
    expect(() => officeIpc.handle('office:proceed', vi.fn())).toThrow(/not an Office 'handle' channel/);
    officeIpc.removeHandler('office:close'); officeIpc.handle('office:close', vi.fn());
    expect(() => officeIpc.handle('office:close', vi.fn())).toThrow(/second handler/);
    officeIpc.removeHandler('office:close');
  });
});
