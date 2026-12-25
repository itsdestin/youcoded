import { describe, expect, it, vi } from 'vitest';
import { officeAtHost } from '../../src/renderer/remote-office';

/** A computer that can end the phone's documents (asleep too long, restarted). */
function computer() {
  let n = 0; let live = ''; const calls: string[] = []; let drop = 0; let saved = 'ok';
  const lost = () => { if (drop > 0) { drop -= 1; throw Object.assign(new Error('Lost'), { outcomeUnknown: true }); } };
  const office = {
    open: vi.fn(async (_p: string) => { lost(); live ||= `t${++n}`; return { ok: true as const, token: live, origin: `office://${live}`, phone: { port: 9920, base: '/e1', key: 'k' } }; }),
    status: async () => ({ available: true, recent: [], project: null, phone: { port: 9920, base: '/e1' } }),
    invoke: vi.fn(async (token: string, cmd: string, args: any): Promise<unknown> => { lost(); if (token !== live) throw new Error('refused'); calls.push(`${token} ${cmd}${args?.resume ? ` after ${args.resume}` : ''}`); return cmd === 'save_file' ? saved : 'ok'; }),
    close: vi.fn(async (token: string) => { lost(); if (token === live) live = ''; }),
    onChanged: () => () => {},
  };
  return { office, calls, end: () => { live = ''; }, saves: (as: string) => { saved = as; }, drop: (k: number) => { drop = k; }, live: () => live };
}
const at = (c: ReturnType<typeof computer>, host = () => 'h') => officeAtHost(c.office, host, async () => {});

describe('officeAtHost', () => {
  it('names the computer, not the page: a phone app’s own page comes from the phone', async () => {
    let host = '100.64.0.5';
    const o = at(computer(), () => host);
    expect(await o.open('/x')).toMatchObject({ origin: 'http://100.64.0.5:9920', page: 'http://100.64.0.5:9920/e1/index.html?k=k' });
    host = 'desk.tail1.ts.net';
    expect(await o.status(null)).toMatchObject({ editorOrigin: 'http://desk.tail1.ts.net:9920/e1' });
  });

  it('opens a file the computer had closed again, so typing done since is saved', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    c.end();
    await o.invoke('t1', 'save_changes', {});
    await o.invoke('t1', 'write_editor_bin', { data: 'AAAA' });
    await o.invoke('t1', 'save_file', {});
    expect(c.calls).toEqual(['t2 open_file after t1', 't2 save_changes', 't2 write_editor_bin', 't2 save_file']);
  });

  it('opens the editor afresh once its typing is saved, and says when it went into a copy', async () => {
    for (const [saved, told] of [['ok', [{ path: '/x', token: 't1', outside: true, renewed: true }]],
      ['copy:x (copy from phone).docx', [{ path: '/x', token: 't1', copiedAs: 'x (copy from phone).docx' }, { path: '/x', token: 't1', outside: true, renewed: false }]]] as const) {
      const c = computer(); const o = at(c); const heard: unknown[] = [];
      o.onChanged((p) => heard.push(p));
      await o.open('/x');
      c.end(); c.saves(saved);
      await o.invoke('t1', 'write_editor_bin', { data: 'AAAA' });
      expect(await o.invoke('t1', 'save_file', {})).toBe('ok');
      await vi.waitFor(() => expect(heard).toEqual(told));
    }
  });

  it('says a save went into a copy even when the session never ended', async () => {
    const c = computer(); const o = at(c); const heard: unknown[] = [];
    o.onChanged((p) => heard.push(p));
    await o.open('/x');
    c.saves('copy:x (copy from phone).docx');
    expect(await o.invoke('t1', 'save_file', {})).toBe('ok');
    await vi.waitFor(() => expect(heard).toEqual([{ path: '/x', token: 't1', copiedAs: 'x (copy from phone).docx' }, { path: '/x', token: 't1', outside: true, renewed: false }]));
  });

  it('closes a file on the computer only when its last editor here lets go', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    await o.open('/x');
    await o.close('t1');
    expect(c.live()).toBe('t1');
    await o.close('t1');
    expect(c.live()).toBe('');
  });

  it('lets go of the new session when the computer cannot go on from the old one', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    c.end();
    c.office.invoke.mockRejectedValueOnce(new Error('refused')).mockRejectedValueOnce(new Error('no longer has what it needs'));
    await expect(o.invoke('t1', 'save_changes', {})).rejects.toThrow(/no longer/);
    await vi.waitFor(() => expect(c.live()).toBe(''));
  });

  it('never calls a save done when the new session has not been given what was typed', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    await o.invoke('t1', 'write_editor_bin', { data: 'AAAA' });
    c.end();
    await expect(o.invoke('t1', 'save_file', {})).rejects.toThrow(/still here/);
    expect(c.calls).not.toContain('t2 save_file');
    await o.invoke('t1', 'write_editor_bin', { data: 'AAAA' });
    await o.invoke('t1', 'save_file', {});
    expect(c.calls).toContain('t2 save_file');
  });

  it('passes on a refusal of a file that is still open', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    c.office.invoke.mockRejectedValueOnce(new Error('refused'));
    await expect(o.invoke('t1', 'odd', {})).rejects.toThrow('refused');
  });

  it('asks again when an open or a close was lost on the way, so no file stays locked', async () => {
    const c = computer(); const o = at(c);
    c.drop(2);
    expect(await o.open('/x')).toMatchObject({ ok: true });
    c.drop(3);
    await o.close('t1');
    expect(c.live()).toBe('');
  });

  it('a close still on its way never ends the same file opened again', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    c.drop(1);
    const closing = o.close('t1');
    await o.open('/x');
    await closing;
    expect(c.live()).toBe('t1');
  });

  it('says a file is too large instead of losing the connection over it', async () => {
    const c = computer(); const o = at(c);
    await o.open('/x');
    c.office.invoke.mockResolvedValueOnce('A'.repeat(35_000_001));
    await expect(o.invoke('t1', 'open_file', {})).rejects.toThrow(/too large/);
  });
});
